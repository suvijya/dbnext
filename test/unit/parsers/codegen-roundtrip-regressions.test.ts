import { describe, expect, it } from 'vitest';
import { djangoParser } from '../../../src/parsers/django';
import { typeormParser } from '../../../src/parsers/typeorm';

/** Parser gaps found by round-tripping generated code (see test/unit/codegen/roundtrip.test.ts). */

describe('django: composite primary keys, Meta columns, ArrayField', () => {
  const res = djangoParser.parse({
    path: 'shop/models.py',
    text: `
from django.contrib.postgres.fields import ArrayField
from django.db import models


class OrderItem(models.Model):
    pk = models.CompositePrimaryKey("order", "product_code")
    order = models.ForeignKey("Order", on_delete=models.CASCADE)
    product_code = models.CharField(max_length=20, db_column="sku")
    tags = ArrayField(models.TextField(), null=True)

    class Meta:
        db_table = "order_items"
        indexes = [models.Index(fields=["order", "product_code"], name="order_items_idx")]
        constraints = [models.UniqueConstraint(fields=["order", "tags"], name="order_items_tags_key")]
        unique_together = [("order", "product_code")]
`,
  });
  const item = res.entities.find((e) => e.name === 'order_items')!;

  it('reads CompositePrimaryKey (Django 5.2) instead of adding an implicit id', () => {
    expect(item.columns.map((c) => c.name)).toEqual(['order_id', 'sku', 'tags']);
    expect(item.columns.filter((c) => c.primaryKey).map((c) => c.name)).toEqual(['order_id', 'sku']);
  });

  it('maps Meta field names to database columns', () => {
    expect(item.indexes).toEqual([
      { columns: ['order_id', 'sku'], unique: false, name: 'order_items_idx' },
      { columns: ['order_id', 'tags'], unique: true, name: 'order_items_tags_key' },
      { columns: ['order_id', 'sku'], unique: true },
    ]);
  });

  it('keeps the element type of ArrayField', () => {
    expect(item.columns.find((c) => c.name === 'tags')!.type).toBe('ArrayField(TextField)');
  });
});

describe('typeorm: explicit primary key types and composite join columns', () => {
  const res = typeormParser.parse({
    path: 'src/entities.ts',
    text: `
import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'warehouses' })
export class Warehouse {
  @PrimaryColumn({ name: 'region', type: 'char', length: 2 })
  region!: string;

  @PrimaryColumn({ name: 'code', type: 'varchar', length: 10 })
  code!: string;
}

@Entity({ name: 'orders' })
export class Order {
  @PrimaryGeneratedColumn({ name: 'id', type: 'bigint' })
  id!: string;

  @Column({ name: 'warehouse_region', type: 'char', length: 2, nullable: true })
  warehouseRegion!: string | null;

  @Column({ name: 'warehouse_code', type: 'varchar', length: 10, nullable: true })
  warehouseCode!: string | null;

  @ManyToOne(() => Warehouse, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn([{ name: 'warehouse_region', referencedColumnName: 'region' }, { name: 'warehouse_code', referencedColumnName: 'code' }])
  warehouse!: Warehouse | null;
}
`,
  });
  const orders = res.entities.find((e) => e.name === 'orders')!;

  it('uses the type option of @PrimaryGeneratedColumn over the TS annotation', () => {
    expect(orders.columns.find((c) => c.name === 'id')!.type).toBe('bigint');
  });

  it('reads @JoinColumn([...]) as one composite foreign key without inventing a column', () => {
    expect(orders.columns.map((c) => c.name)).toEqual(['id', 'warehouse_region', 'warehouse_code']);
    const rel = res.relations.find((r) => r.to.model === 'Warehouse')!;
    expect(rel.fromColumns).toEqual(['warehouse_region', 'warehouse_code']);
    expect(rel.toColumns).toEqual(['region', 'code']);
    expect(rel.onDelete).toBe('SET NULL');
    expect(rel.optional).toBe(true);
  });
});
