/**
 * "Generate code from schema": translates the resolved schema, whatever technology it was read
 * from, into another technology's schema code that maps the SAME database (table and column names
 * are kept; only code identifiers change). Pure TypeScript: used by the extension (desktop and web)
 * and the CLI. Nothing is written to disk here.
 */

import type { SchemaModel } from '../model';
import type { CodegenOptions } from './common';
import { generateDjango } from './django';
import { generateDrizzle } from './drizzle';
import { generatePrisma } from './prisma';
import { generatePydantic } from './pydantic';
import { generateSqlAlchemy } from './sqlalchemy';
import { generateTypeOrm } from './typeorm';
import { generateTypeScript } from './typescript';
import { generateZod } from './zod';

export type { CodegenOptions } from './common';

export const CODEGEN_TARGET_IDS = ['prisma', 'drizzle', 'sqlalchemy', 'django', 'typeorm', 'typescript', 'zod', 'pydantic'] as const;
export type CodegenTargetId = (typeof CODEGEN_TARGET_IDS)[number];

export interface CodegenTarget {
  id: CodegenTargetId;
  label: string;
  /** One-line description (quick pick detail). */
  description: string;
  /** VS Code language id of the generated document. */
  language: string;
  /** Suggested file name. */
  fileName: string;
  generate(model: SchemaModel, options?: CodegenOptions): string;
}

export const CODEGEN_TARGETS: readonly CodegenTarget[] = [
  { id: 'prisma', label: 'Prisma', description: 'schema.prisma models with @@map / @map, relations on both sides', language: 'prisma', fileName: 'schema.prisma', generate: generatePrisma },
  { id: 'drizzle', label: 'Drizzle ORM', description: 'pg-core / mysql-core / sqlite-core tables and relations()', language: 'typescript', fileName: 'schema.ts', generate: generateDrizzle },
  { id: 'sqlalchemy', label: 'SQLAlchemy 2.0', description: 'typed declarative models (Mapped, mapped_column, relationship)', language: 'python', fileName: 'models.py', generate: generateSqlAlchemy },
  { id: 'django', label: 'Django', description: 'models.py with Meta.db_table, ForeignKey, ManyToManyField(through=…)', language: 'python', fileName: 'models.py', generate: generateDjango },
  { id: 'typeorm', label: 'TypeORM', description: '@Entity classes with @Column, @ManyToOne / @OneToMany, @ManyToMany', language: 'typescript', fileName: 'entities.ts', generate: generateTypeOrm },
  { id: 'typescript', label: 'TypeScript types', description: 'row interfaces, enums as string unions, nullable as | null', language: 'typescript', fileName: 'db-types.ts', generate: generateTypeScript },
  { id: 'zod', label: 'Zod schemas', description: 'z.object row schemas with inferred types', language: 'typescript', fileName: 'db-schemas.ts', generate: generateZod },
  { id: 'pydantic', label: 'Pydantic v2', description: 'BaseModel row classes with Optional, Literal enums, Field(max_length)', language: 'python', fileName: 'schemas.py', generate: generatePydantic },
];

export function codegenTarget(id: string): CodegenTarget | undefined {
  return CODEGEN_TARGETS.find((t) => t.id === id);
}

/** Generates `target` code for `model`; `entityIds` restricts it to a subset (saved view / visible tables). */
export function generateCode(model: SchemaModel, target: CodegenTargetId, options: CodegenOptions = {}): string {
  const t = codegenTarget(target);
  if (!t) throw new Error(`Unknown code generation target "${target}"`);
  return t.generate(model, options);
}
