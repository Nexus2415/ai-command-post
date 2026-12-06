#!/usr/bin/env python3
"""ARN-260: real, disposable PostgreSQL tests. No external database access."""
import os
from pathlib import Path
import subprocess
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
bins = sorted(Path("/usr/lib/postgresql").glob("*/bin/initdb"),
              key=lambda p: int(p.parent.parent.name), reverse=True)
if not bins:
    raise SystemExit("PostgreSQL server binaries required for lifecycle integration tests")
bin_dir = bins[0].parent
env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}

def run(cmd, **kw):
    return subprocess.run([str(x) for x in cmd], env=env, check=True, text=True,
                          timeout=60, **kw)

with tempfile.TemporaryDirectory(prefix="arn260-") as tmp:
    data = Path(tmp) / "data"
    run([bin_dir / "initdb", "-D", data, "-A", "trust", "--no-locale", "-U", "arn260_admin"],
        stdout=subprocess.DEVNULL)
    ctl = [bin_dir / "pg_ctl", "-D", data]
    run([*ctl, "-l", Path(tmp) / "server.log", "-o", f"-F -h '' -k {tmp} -p 55432", "-w", "start"])
    try:
        psql = [str(bin_dir / "psql"), "-X", "-qAt", "-v", "ON_ERROR_STOP=1",
                "-h", tmp, "-p", "55432", "-U", "arn260_admin", "-d", "postgres"]

        def sql(q):
            return run([*psql, "-c", q], capture_output=True).stdout.strip()

        def expect(q, expected):
            got = sql(q)
            if got != expected:
                raise AssertionError(f"Expected {expected!r}; got {got!r}: {q}")

        def new_project():
            p = str(uuid.uuid4())
            v = sql(f"insert into public.ws_projects(id,name) values('{p}','Synthetic') returning lifecycle_version")
            return p, v

        def rpc(p, v, archive):
            return f"select status from public.ws_project_lifecycle('{p}','{v}',{str(archive).lower()})"

        sql("create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls")
        run([*psql, "-f", ROOT / "db/workspace.sql"], stdout=subprocess.DEVNULL)
        # Model the existing backend's table privileges, NOT a production grant or proof of its identity.
        sql("grant select,insert,update on public.ws_projects,public.ws_threads,public.ws_notes,public.ws_agents,public.ws_connectors,public.ws_messages,public.ws_actions to service_role; grant execute on function public.ws_spend(uuid,timestamptz) to service_role")
        service = "set role service_role; "
        p, v = new_project()
        run([*psql, "-f", ROOT / "db/workspace.sql"], stdout=subprocess.DEVNULL)
        expect(f"select lifecycle_version from public.ws_projects where id='{p}'", v)
        for role in ("anon", "authenticated"):
            expect(f"select has_function_privilege('{role}','public.ws_project_lifecycle(uuid,uuid,boolean)','execute')", "f")
            expect(f"select has_table_privilege('{role}','public.ws_projects','update')", "f")
        expect("select relrowsecurity from pg_class where oid='public.ws_projects'::regclass", "t")
        expect(service + rpc(p, v, True), "ok")
        expect(service + rpc(p, v, True), "stale")
        archived = sql(f"select lifecycle_version from public.ws_projects where id='{p}' and archived_at is not null")
        expect(service + rpc(p, archived, False), "ok")
        expect(service + rpc(p, v, True), "stale")
        expect(service + rpc(str(uuid.uuid4()), v, True), "not_found")
        expect(f"select count(*) from public.ws_projects where id='{p}' and archived_at is null", "1")

        def child_insert(p, kind):
            if kind == "thread":
                return f"insert into public.ws_threads(project_id,title,model) values('{p}','Synthetic','claude')"
            if kind == "agent":
                return f"insert into public.ws_agents(project_id,name,prompt,model,cadence,enabled) values('{p}','Synthetic','Synthetic','claude','daily',false)"
            if kind == "note":
                return f"insert into public.ws_notes(project_id,content) values('{p}','Synthetic')"
            return f"insert into public.ws_connectors(project_id,kind,name,spec,fingerprint) values('{p}','http','testconn','{{}}','{'a'*32}')"

        def reject_child(p, kind):
            # 23514 is the lifecycle trigger's expected refusal, not any arbitrary SQL error.
            return ("do $$ begin " + child_insert(p,kind) +
                    "; raise exception 'archived project accepted child'; exception when check_violation then null; end $$")

        for kind in ("thread", "agent", "note", "connector"):
            p, v = new_project()
            sql(service + child_insert(p, kind))
            expect(service + rpc(p, v, True), "not_empty")
        p, v = new_project()
        tid = sql(service + child_insert(p, "thread") + " returning id")
        sql(service + f"insert into public.ws_messages(thread_id,role,content,cost_usd) values('{tid}','assistant','Synthetic',0.70);"
            f"insert into public.ws_actions(thread_id,kind,payload,fingerprint,status,expires_at) values('{tid}','linear_comment','{{}}','{'b'*32}','running',now()+interval '1 day')")
        expect(service + rpc(p,v,True), "not_empty")
        expect(service + f"select thread_usd=0.70 from public.ws_spend('{tid}','2000-01-01')", "t")
        expect(service + f"select count(*) from public.ws_actions where thread_id='{tid}' and status='running'", "1")

        def wait_for(q):
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if sql(q) == "t":
                    return
                time.sleep(.05)
            raise AssertionError("Expected concurrent database state not observed: " + q)

        def race(kind, archive_first):
            p,v = new_project()
            # Separate sessions; observe the actual blocker rather than relying on sleep timing.
            a_env = dict(env, PGAPPNAME="arn260_first")
            b_env = dict(env, PGAPPNAME="arn260_second")
            a = subprocess.Popen(psql, env=a_env, text=True, stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            b = None
            try:
                first = rpc(p,v,True) if archive_first else child_insert(p,kind)
                a.stdin.write("begin; " + service + first + ";\n")
                a.stdin.flush()
                wait_for("select exists(select 1 from pg_stat_activity where application_name='arn260_first' and state='idle in transaction')")
                second = reject_child(p,kind) if archive_first else rpc(p,v,True)
                b = subprocess.Popen([*psql,"-c",service+second],env=b_env,text=True,
                                     stdout=subprocess.PIPE,stderr=subprocess.PIPE)
                wait_for("select exists(select 1 from pg_stat_activity where application_name='arn260_second' and cardinality(pg_blocking_pids(pid))>0)")
                out_a,err_a = a.communicate("commit;\n",timeout=15)
                out_b,err_b = b.communicate(timeout=15)
                if a.returncode or b.returncode:
                    raise AssertionError(f"Race failed: {err_a} {err_b}")
                if archive_first:
                    assert out_a.strip()=="ok",out_a
                    expect(f"select archived_at is not null from public.ws_projects where id='{p}'","t")
                else:
                    assert out_b.strip()=="not_empty",out_b
                    expect(f"select archived_at is null from public.ws_projects where id='{p}'","t")
                print(f"PASS race: {kind}, archive_first={archive_first}")
            finally:
                for proc in (a,b):
                    if proc is not None and proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=5)

        for kind in ("thread","agent"):
            for first in (True,False):
                race(kind, first)
        print("PASS ARN-260 disposable PostgreSQL lifecycle, ACLs, history, replay and four lock-order races")
    finally:
        run([*ctl,"-m","immediate","-w","stop"])
