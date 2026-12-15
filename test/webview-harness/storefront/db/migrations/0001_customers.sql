-- Storefront fixture for the marketplace screenshots (fictional e-commerce schema).

CREATE TABLE customers (
  id          bigserial PRIMARY KEY,
  email       varchar(255) NOT NULL UNIQUE,
  full_name   varchar(120) NOT NULL,
  phone       varchar(32),
  marketing_opt_in boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE addresses (
  id           bigserial PRIMARY KEY,
  customer_id  bigint NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  line1        varchar(200) NOT NULL,
  line2        varchar(200),
  city         varchar(100) NOT NULL,
  postal_code  varchar(20) NOT NULL,
  country_code char(2) NOT NULL
);
CREATE INDEX addresses_customer_id_idx ON addresses (customer_id);
