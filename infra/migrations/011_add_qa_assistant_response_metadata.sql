BEGIN;

-- Preserve the declared generation mode and body-free evidence references for
-- server-authored QA answers.  Existing conversations stay readable: their
-- historic rows have NULL metadata.
ALTER TABLE qa_conversation_messages
    ADD COLUMN IF NOT EXISTS assistant_metadata JSONB;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'ck_qa_messages_assistant_metadata_object'
          AND conrelid = to_regclass('public.qa_conversation_messages')
    ) THEN
        ALTER TABLE qa_conversation_messages
            ADD CONSTRAINT ck_qa_messages_assistant_metadata_object
            CHECK (
                assistant_metadata IS NULL
                OR jsonb_typeof(assistant_metadata) = 'object'
            );
    END IF;
END;
$$;

COMMIT;
