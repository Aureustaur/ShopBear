import { sql, type Kysely } from 'kysely';

// Weekly shift plan per location and user. ISO weekday: 1 Monday to 7 Sunday. Schedules do not create shifts.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE shift_schedules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES users(id),
      day_of_week smallint NOT NULL CHECK(day_of_week BETWEEN 1 AND 7),
      start_time time NOT NULL, end_time time NOT NULL, note text,
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK(end_time > start_time), UNIQUE(organization_id,id), UNIQUE(location_id,id),
      UNIQUE(location_id,user_id,day_of_week,start_time),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE INDEX shift_schedules_location_day ON shift_schedules(location_id, day_of_week, start_time);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE shift_schedules;`.execute(db);
}
