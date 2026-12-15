-- PostgreSQL schema with one example of most Schema Doctor findings.
CREATE TYPE order_status AS ENUM ('pending', 'paid', 'shipped');

CREATE TABLE accounts (
  id bigserial PRIMARY KEY,
  email varchar(255) NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE "user" (
  id bigserial PRIMARY KEY,
  account_id integer NOT NULL REFERENCES accounts (id),
  "order" integer,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE event_log (
  happened_at timestamptz NOT NULL,
  payload jsonb
);

CREATE TABLE orders (
  id bigserial PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES accounts (id) ON DELETE SET NULL,
  status order_status NOT NULL DEFAULT 'refunded',
  coupon_code varchar(32),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_account_id_idx ON orders (account_id);
CREATE INDEX orders_account_id_created_idx ON orders (account_id, created_at);
CREATE INDEX orders_account_id_copy_idx ON orders (account_id);
CREATE INDEX orders_open_idx ON orders (account_id) WHERE status = 'pending';

CREATE TABLE coupons (
  id bigserial PRIMARY KEY,
  code varchar(32) NOT NULL
);
ALTER TABLE orders ADD CONSTRAINT orders_coupon_fk FOREIGN KEY (coupon_code) REFERENCES coupons (code);

CREATE TABLE teams (
  id bigserial PRIMARY KEY,
  owner_id bigint NOT NULL
);
CREATE TABLE members (
  id bigserial PRIMARY KEY,
  team_id bigint NOT NULL REFERENCES teams (id)
);
ALTER TABLE teams ADD CONSTRAINT teams_owner_fk FOREIGN KEY (owner_id) REFERENCES members (id);
CREATE INDEX members_team_id_idx ON members (team_id);
CREATE INDEX teams_owner_id_idx ON teams (owner_id);
CREATE INDEX user_account_id_idx ON "user" (account_id);
