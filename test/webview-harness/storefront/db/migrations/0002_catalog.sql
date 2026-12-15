CREATE TABLE categories (
  id         bigserial PRIMARY KEY,
  parent_id  bigint REFERENCES categories (id) ON DELETE SET NULL,
  name       varchar(100) NOT NULL,
  slug       varchar(100) NOT NULL UNIQUE
);

CREATE TABLE products (
  id           bigserial PRIMARY KEY,
  category_id  bigint REFERENCES categories (id) ON DELETE SET NULL,
  name         varchar(200) NOT NULL,
  description  text,
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX products_category_id_idx ON products (category_id);

CREATE TABLE product_variants (
  id          bigserial PRIMARY KEY,
  product_id  bigint NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  sku         varchar(64) NOT NULL UNIQUE,
  title       varchar(120) NOT NULL,
  price       numeric(10, 2) NOT NULL,
  weight_grams integer
);
CREATE INDEX product_variants_product_id_idx ON product_variants (product_id);

CREATE TABLE tags (
  id     bigserial PRIMARY KEY,
  label  varchar(60) NOT NULL UNIQUE
);

CREATE TABLE product_tags (
  product_id  bigint NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  tag_id      bigint NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
  PRIMARY KEY (product_id, tag_id)
);
CREATE INDEX product_tags_tag_id_idx ON product_tags (tag_id);

CREATE TABLE warehouses (
  id     bigserial PRIMARY KEY,
  code   varchar(16) NOT NULL UNIQUE,
  city   varchar(100) NOT NULL
);

CREATE TABLE stock_levels (
  warehouse_id  bigint NOT NULL REFERENCES warehouses (id) ON DELETE CASCADE,
  variant_id    bigint NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  on_hand       integer NOT NULL DEFAULT 0,
  reserved      integer NOT NULL DEFAULT 0,
  PRIMARY KEY (warehouse_id, variant_id)
);
CREATE INDEX stock_levels_variant_id_idx ON stock_levels (variant_id);
