-- Add per-room catalog time-slot allowlisting alongside custom recurring blocked periods.
ALTER TABLE "Room"
  ADD COLUMN "restrictToAllowedSlots" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "RoomAllowedSlot" (
  "roomId" TEXT NOT NULL,
  "slotId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "RoomAllowedSlot_pkey" PRIMARY KEY ("roomId", "slotId")
);

CREATE INDEX "RoomAllowedSlot_slotId_idx" ON "RoomAllowedSlot"("slotId");

ALTER TABLE "RoomAllowedSlot"
  ADD CONSTRAINT "RoomAllowedSlot_roomId_fkey"
  FOREIGN KEY ("roomId") REFERENCES "Room"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "RoomAllowedSlot"
  ADD CONSTRAINT "RoomAllowedSlot_slotId_fkey"
  FOREIGN KEY ("slotId") REFERENCES "TimeSlot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Recurring weekly pairings enforce physical room bookings, custom blocked periods,
-- and per-room allowed catalog time slots when `restrictToAllowedSlots` is enabled.
CREATE OR REPLACE FUNCTION enforce_pairing_room() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT NEW."scheduleConfirmed" OR NEW."roomId" IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('booking-room:' || NEW."roomId", 0));
  IF EXISTS (SELECT 1 FROM "Pairing" p WHERE p.id <> NEW.id AND p."scheduleConfirmed"
    AND p."roomId" = NEW."roomId" AND p."termId" = NEW."termId" AND p."dayOfWeek" = NEW."dayOfWeek"
    AND p."startMin" < NEW."endMin" AND p."endMin" > NEW."startMin"
    AND NOT EXISTS (
      SELECT 1 FROM "PairingExecutionSuccessor" edge
      JOIN "Pairing" target ON target.id = edge."targetPairingId" AND target."termId" = p."termId"
      WHERE edge."sourcePairingId" = p.id
    )
    AND NOT (NEW."groupId" IS NOT NULL AND p."groupId" IS NOT NULL AND p."groupId" = NEW."groupId" AND p."tutorId" = NEW."tutorId"))
    OR EXISTS (SELECT 1 FROM "RoomUnavailability" b WHERE b."roomId" = NEW."roomId" AND b."dayOfWeek" = NEW."dayOfWeek" AND b."startMin" < NEW."endMin" AND b."endMin" > NEW."startMin")
    OR EXISTS (
      SELECT 1 FROM "Room" r
      WHERE r.id = NEW."roomId"
        AND r."restrictToAllowedSlots"
        AND NOT EXISTS (
          SELECT 1 FROM "RoomAllowedSlot" a
          JOIN "TimeSlot" s ON s.id = a."slotId"
          WHERE a."roomId" = NEW."roomId"
            AND (
              (NEW."timeSlotId" IS NOT NULL AND a."slotId" = NEW."timeSlotId")
              OR (s."active" AND s."dayOfWeek" = NEW."dayOfWeek" AND s."startMin" <= NEW."startMin" AND s."endMin" >= NEW."endMin")
            )
        )
    ) THEN
    RAISE EXCEPTION 'Room already allocated at this time' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END; $$;

CREATE OR REPLACE FUNCTION enforce_room_allowed_slots_on_room() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT NEW."restrictToAllowedSlots" THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('booking-room:' || NEW.id, 0));
  IF EXISTS (
    SELECT 1 FROM "Pairing" p JOIN "Term" t ON t.id = p."termId"
    WHERE NOT EXISTS (
      SELECT 1 FROM "PairingExecutionSuccessor" edge
      JOIN "Pairing" target ON target.id = edge."targetPairingId" AND target."termId" = p."termId"
      WHERE edge."sourcePairingId" = p.id
    )
      AND t.active AND p."scheduleConfirmed" AND p."roomId" = NEW.id
      AND NOT EXISTS (
        SELECT 1 FROM "RoomAllowedSlot" a
        JOIN "TimeSlot" s ON s.id = a."slotId"
        WHERE a."roomId" = NEW.id
          AND (
            (p."timeSlotId" IS NOT NULL AND a."slotId" = p."timeSlotId")
            OR (s."active" AND s."dayOfWeek" = p."dayOfWeek" AND s."startMin" <= p."startMin" AND s."endMin" >= p."endMin")
          )
      )
  ) THEN
    RAISE EXCEPTION 'Room already allocated at this time' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END; $$;

CREATE TRIGGER room_allowed_slots_room_guard
  BEFORE UPDATE OF "restrictToAllowedSlots" ON "Room"
  FOR EACH ROW EXECUTE FUNCTION enforce_room_allowed_slots_on_room();

CREATE OR REPLACE FUNCTION enforce_room_allowed_slot_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('booking-room:' || OLD."roomId", 0));
  IF EXISTS (SELECT 1 FROM "Room" r WHERE r.id = OLD."roomId" AND r."restrictToAllowedSlots")
    AND EXISTS (
      SELECT 1 FROM "Pairing" p JOIN "Term" t ON t.id = p."termId"
      WHERE NOT EXISTS (
        SELECT 1 FROM "PairingExecutionSuccessor" edge
        JOIN "Pairing" target ON target.id = edge."targetPairingId" AND target."termId" = p."termId"
        WHERE edge."sourcePairingId" = p.id
      )
        AND t.active AND p."scheduleConfirmed" AND p."roomId" = OLD."roomId"
        AND NOT EXISTS (
          SELECT 1 FROM "RoomAllowedSlot" a
          JOIN "TimeSlot" s ON s.id = a."slotId"
          WHERE a."roomId" = OLD."roomId"
            AND a."slotId" <> OLD."slotId"
            AND (
              (p."timeSlotId" IS NOT NULL AND a."slotId" = p."timeSlotId")
              OR (s."active" AND s."dayOfWeek" = p."dayOfWeek" AND s."startMin" <= p."startMin" AND s."endMin" >= p."endMin")
            )
        )
    ) THEN
    RAISE EXCEPTION 'Room already allocated at this time' USING ERRCODE = 'P0001';
  END IF;
  RETURN OLD;
END; $$;

CREATE TRIGGER room_allowed_slot_delete_guard
  BEFORE DELETE ON "RoomAllowedSlot"
  FOR EACH ROW EXECUTE FUNCTION enforce_room_allowed_slot_delete();

CREATE TRIGGER recovery_change_journal
  AFTER INSERT OR UPDATE OR DELETE ON "RoomAllowedSlot"
  FOR EACH ROW EXECUTE FUNCTION recovery_capture_change();
