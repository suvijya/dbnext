CREATE TABLE payments (
  id          bigserial PRIMARY KEY,
  order_id    bigint NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  provider    varchar(32) NOT NULL,
  amount      numeric(12, 2) NOT NULL,
  status      varchar(20) NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_order_id_idx ON payments (order_id);

CREATE TABLE refunds (
  id          bigserial PRIMARY KEY,
  payment_id  bigint NOT NULL REFERENCES payments (id) ON DELETE CASCADE,
  amount      numeric(12, 2) NOT NULL,
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refunds_payment_id_idx ON refunds (payment_id);

CREATE TABLE shipments (
  id               bigserial PRIMARY KEY,
  order_id         bigint NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  warehouse_id     bigint NOT NULL REFERENCES warehouses (id),
  carrier          varchar(40) NOT NULL,
  tracking_number  varchar(64),
  shipped_at       timestamptz
);
CREATE INDEX shipments_order_id_idx ON shipments (order_id);

CREATE TABLE reviews (
  id           bigserial PRIMARY KEY,
  product_id   bigint NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  customer_id  bigint NOT NULL REFERENCES customers (id) ON DELETE SET NULL,
  rating       smallint NOT NULL,
  body         text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reviews_product_id_idx ON reviews (product_id);
CREATE INDEX reviews_customer_id_idx ON reviews (customer_id);

CREATE TABLE audit_events (
  customer_id  bigint,
  action       varchar(60) NOT NULL,
  payload      jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
