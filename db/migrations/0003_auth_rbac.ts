import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE roles (code text PRIMARY KEY);
    CREATE TABLE permissions (code text PRIMARY KEY);
    CREATE TABLE role_permissions (role_code text NOT NULL REFERENCES roles(code), permission_code text NOT NULL REFERENCES permissions(code), PRIMARY KEY(role_code, permission_code));
    CREATE TABLE users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      display_name text NOT NULL, email citext, password_hash text, pin_lookup_hash text, pin_hash text, badge_lookup_hash text,
      default_location_id uuid, is_active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, email), UNIQUE(organization_id, pin_lookup_hash), UNIQUE(organization_id, badge_lookup_hash),
      UNIQUE(organization_id, id), FOREIGN KEY(organization_id, default_location_id) REFERENCES locations(organization_id, id)
    );
    CREATE TABLE user_roles (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id), role_code text NOT NULL REFERENCES roles(code),
      location_id uuid REFERENCES locations(id), granted_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      CHECK ((role_code = 'SuperAdmin' AND location_id IS NULL) OR (role_code <> 'SuperAdmin' AND location_id IS NOT NULL)),
      UNIQUE NULLS NOT DISTINCT (user_id, role_code, location_id)
    );
    CREATE TABLE sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id), active_location_id uuid REFERENCES locations(id),
      token_hash text NOT NULL UNIQUE, auth_method text NOT NULL CHECK(auth_method IN ('password','pin','badge')),
      expires_at timestamptz NOT NULL, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE api_keys (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id), location_id uuid NOT NULL REFERENCES locations(id),
      name text NOT NULL, key_prefix text NOT NULL, key_hash text NOT NULL UNIQUE, scopes text[] NOT NULL, created_by uuid NOT NULL REFERENCES users(id),
      expires_at timestamptz NOT NULL, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE login_attempts (
      key text PRIMARY KEY, failures integer NOT NULL DEFAULT 0, locked_until timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
    );
    INSERT INTO roles(code) VALUES ('SuperAdmin'),('Manager'),('Tech'),('Counter');
    INSERT INTO permissions(code) VALUES ('locations.read'),('locations.write'),('settings.branding.read'),('settings.branding.write'),('users.manage'),('api_keys.manage'),('view_all_locations');
    INSERT INTO role_permissions SELECT 'SuperAdmin', code FROM permissions;
    INSERT INTO role_permissions VALUES ('Manager','locations.read'),('Manager','locations.write'),('Manager','settings.branding.read'),('Manager','settings.branding.write'),('Manager','users.manage'),('Manager','api_keys.manage'),('Tech','locations.read'),('Counter','locations.read');
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE login_attempts; DROP TABLE api_keys; DROP TABLE sessions; DROP TABLE user_roles; DROP TABLE users; DROP TABLE role_permissions; DROP TABLE permissions; DROP TABLE roles;`.execute(db);
}
