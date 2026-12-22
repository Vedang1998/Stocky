-- One active supplier per name in a shop, whatever the case (review finding
-- R201-2). The app already refuses a duplicate name, but it reads first and
-- writes after, so two "create supplier" requests at the same moment could
-- both pass the check. This index makes the database refuse the second one;
-- the app turns that refusal into the same "already exists" field message.
--
-- Additive only: one partial unique index, no data changed. Archived
-- suppliers are left out, so an archived supplier may share a name with an
-- active one (restoring it is refused while the name is taken, as before).
-- Prisma's schema cannot describe an expression or partial index, so it is
-- created here only, like "DeadLetter_one_open_per_job".
--
-- If a database already holds two active suppliers whose names differ only
-- in case, this statement fails and nothing is changed. Rename or archive
-- one of them in the app, then run the migration again
-- (`prisma migrate resolve --rolled-back 20261218220000_supplier_active_name_unique`
-- first, as for any failed migration).
--
-- Rollback: DROP INDEX "Supplier_shopId_active_name_key"; the app's own
-- check still refuses a duplicate name outside a race.
CREATE UNIQUE INDEX "Supplier_shopId_active_name_key"
  ON "Supplier" ("shopId", lower("name"))
  WHERE "status" = 'ACTIVE';
