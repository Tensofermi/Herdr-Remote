CREATE TABLE trajectory_meta (cascade_id TEXT);
CREATE TABLE parent_references (parent_id TEXT);
CREATE TABLE trajectory_metadata_blob (data BLOB);
CREATE TABLE steps (step_type INTEGER, status INTEGER);
INSERT INTO trajectory_meta VALUES ('12345678-9abc-4def-8123-456789abcdef');
INSERT INTO steps VALUES (14, 3);
