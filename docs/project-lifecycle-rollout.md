# Project lifecycle: first safe slice (ARN-260)

This draft adds reversible archive/restore for **empty** projects in the existing project sidebar. It is not permanent deletion. A project containing any thread (even an empty thread), note, connector or scheduled agent is refused. Existing work, financial history and approval receipts remain untouched. No existing project is automatically archived.

The SQL uses an expected UUID revision and a parent row lock; project-scoped child creation takes a conflicting share lock and refuses archived parents. The service-only invoker RPC checks scope and emptiness before updating one row. Authentication and same-origin validation remain the existing workspace handler's responsibility. The browser confirms each action and consumes a verified receipt.

## Release prerequisites (not yet verified)
- Review exact head, including all project references and optional document artifacts, verify schema/role identity in ACP's own database. Never use OpsDesk or City storage.
- Run full validate and the added test/project-lifecycle-pg.py in the existing Validate job, using an isolated local PostgreSQL cluster with synthetic roles/data. A green exact-head database-test receipt is required; synthetic backend table privileges do not prove the live workload identity. Test ACLs, RLS, archive/restore and ABA replay, wrong IDs, all nonempty cases, retained spend/approval records and two sessions racing thread/agent creation against archive in both lock orders. Check migration idempotency and failure rollback. Node fake tests are not database proof.
- Obtain separate owner approval before applying schema. New application queries require the additive columns and RPC; apply and verify the reviewed schema before deploying the app. Do not merge/deploy on the assumption the schema is present. No production data, schema or permission change is authorized here.
- Check iPhone/desktop confirmation, error messages, restoration and existing chat/task controls. Reconcile with ARN-259 if the navigation PR lands first.

## Remaining lifecycle work
Archiving nonempty projects requires durable execution drain, context/tool isolation, pending-action handling and external work reconciliation. Permanent deletion requires independently reviewed retention and financial evidence design. This implementation intentionally does not claim either capability or permit any cascade deletion.

— ChatGPT
