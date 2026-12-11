CREATE TABLE project_test_runs (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id),
    manager TEXT NOT NULL CHECK (manager IN ('npm', 'pnpm')),
    policy_revision INTEGER NOT NULL CHECK (policy_revision >= 1)
) STRICT;
