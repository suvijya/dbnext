CREATE TYPE order_status AS ENUM ('pending', 'paid', 'shipped', 'delivered', 'cancelled', 'refunded');

CREATE TABLE carts (
  id           bigserial PRIMARY KEY,
  customer_id  bigint REFERENCES customers (id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX carts_customer_id_idx ON carts (customer_id);

CREATE TABLE cart_items (
  id          bigserial PRIMARY KEY,
  cart_id     bigint NOT NULL REFERENCES carts (id) ON DELETE CASCADE,
  variant_id  bigint NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  quantity    integer NOT NULL DEFAULT 1
);
CREATE INDEX cart_items_cart_id_idx ON cart_items (cart_id);
CREATE INDEX cart_items_variant_id_idx ON cart_items (variant_id);

CREATE TABLE orders (
  id                   bigserial PRIMARY KEY,
  customer_id          bigint NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  shipping_address_id  bigint REFERENCES addresses (id) ON DELETE SET NULL,
  billing_address_id   bigint REFERENCES addresses (id) ON DELETE SET NULL,
  status               order_status NOT NULL DEFAULT 'pending',
  total                numeric(12, 2) NOT NULL,
  currency             char(3) NOT NULL DEFAULT 'EUR',
  placed_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_customer_id_idx ON orders (customer_id);
CREATE INDEX orders_shipping_address_id_idx ON orders (shipping_address_id);
CREATE INDEX orders_billing_address_id_idx ON orders (billing_address_id);

CREATE TABLE order_items (
  id          bigserial PRIMARY KEY,
  order_id    bigint NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  variant_id  integer NOT NULL REFERENCES product_variants (id) ON DELETE RESTRICT,
  quantity    integer NOT NULL,
  unit_price  double precision NOT NULL
);
CREATE INDEX order_items_order_id_idx ON order_items (order_id);

CREATE TABLE coupons (
  id           bigserial PRIMARY KEY,
  code         varchar(32) NOT NULL UNIQUE,
  percent_off  smallint NOT NULL,
  expires_at   timestamptz
);

CREATE TABLE order_coupons (
  order_id   bigint NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  coupon_id  bigint NOT NULL REFERENCES coupons (id) ON DELETE RESTRICT,
  PRIMARY KEY (order_id, coupon_id)
);
CREATE INDEX order_coupons_coupon_id_idx ON order_coupons (coupon_id);
