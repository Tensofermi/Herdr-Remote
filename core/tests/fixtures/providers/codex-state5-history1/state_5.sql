CREATE TABLE threads (
  id TEXT, name TEXT, title TEXT, first_user_message TEXT,
  created_at_ms INTEGER, updated_at_ms INTEGER, archived INTEGER, cwd TEXT,
  originator TEXT, thread_source TEXT, agent_role TEXT, agent_path TEXT,
  attached_thread_parent_id TEXT, rollout_path TEXT
);
