/**
 * Tenant scope for relation filters inside a `where` (C-02, "nested relation
 * where").
 *
 * TenantDb scopes the model a query starts from, and the relations it loads
 * through `include` and `select`. A filter that reaches a related row inside
 * `where` (`supplier: { name }`, `lineItems: { some }`) is a third way to
 * read that row: the answer says whether a related row matches. This module
 * walks a caller's `where` and puts the related model's tenant scope into
 * every such filter, so a related row of another shop, or one whose shop
 * cannot be proven, never decides the answer:
 *
 * - `some`, `none`, `is`, `isNot` and the to-one shorthand match only rows in
 *   the scope;
 * - `every` ignores rows outside the scope.
 *
 * The scope put there is made two-valued first (`twoValuedScope`): for a row
 * whose `shopId` is empty, SQL answers "unknown" to `shopId = …`, and under
 * a `NOT` or an `isNot` an unknown that depends on the caller's condition
 * would again let that row's content decide the answer.
 *
 * A relation filter it does not know how to scope is refused, not passed on.
 */

import { Prisma } from "@prisma/client";
import { TenantAccessError } from "./errors";
import { mergeWhere } from "./legacy-scope";
import { MERCHANT_MODEL_SET, type MerchantOwnedModel } from "./models";

type RelationField = { target: string; many: boolean };
type ModelFields = {
  relations: Map<string, RelationField>;
  /** `shopId` may be empty in the schema (models from before PR 3). */
  nullableShopId: boolean;
};

/** The tenant scope of a related model, as TenantDb resolves it. */
export type RelationScopeFor = (
  model: MerchantOwnedModel,
) => Promise<Record<string, unknown>>;

const LOGICAL_KEYS = new Set(["AND", "OR", "NOT"]);
const TO_MANY_KEYS = new Set(["some", "every", "none"]);
const TO_ONE_KEYS = new Set(["is", "isNot"]);

let fieldsByModel: Map<string, ModelFields> | null = null;

/**
 * Relation fields come from the Prisma schema itself, not from the relation
 * metadata TenantDb keeps for includes: a relation missing from that list
 * must still be scoped here.
 */
function fieldsOf(model: string): ModelFields {
  if (!fieldsByModel) {
    fieldsByModel = new Map();
    for (const entry of Prisma.dmmf.datamodel.models) {
      const relations = new Map<string, RelationField>();
      let nullableShopId = false;
      for (const field of entry.fields) {
        if (field.kind === "object") {
          relations.set(field.name, { target: field.type, many: field.isList });
        } else if (field.name === "shopId") {
          nullableShopId = !field.isRequired;
        }
      }
      fieldsByModel.set(entry.name, { relations, nullableShopId });
    }
  }
  const fields = fieldsByModel.get(model);
  if (!fields) {
    throw new TenantAccessError(
      "unknown_merchant_model",
      `No schema metadata for ${model}; its where cannot be scoped`,
    );
  }
  return fields;
}

/**
 * The same scope, answering false and never "unknown" for a row whose
 * `shopId` is empty: `shopId = x` becomes `shopId = x AND shopId IS NOT NULL`
 * wherever the column may be empty, also in the parent scopes inside it.
 */
export function twoValuedScope(model: string, scope: unknown): unknown {
  if (Array.isArray(scope)) {
    return scope.map((part) => twoValuedScope(model, part));
  }
  if (!isPlainObject(scope)) return scope;
  const { relations, nullableShopId } = fieldsOf(model);

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(scope)) {
    const relation = relations.get(key);
    if (key === "shopId" && typeof value === "string" && nullableShopId) {
      out[key] = { equals: value, not: null };
    } else if (LOGICAL_KEYS.has(key)) {
      out[key] = twoValuedScope(model, value);
    } else if (relation) {
      out[key] = twoValuedScope(relation.target, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * The merchant model a relation field leads to; null for a scalar field and
 * for a relation to data that is not merchant-owned.
 */
export function merchantRelationTarget(
  model: string,
  field: string,
): string | null {
  const target = fieldsOf(model).relations.get(field)?.target;
  return target && MERCHANT_MODEL_SET.has(target) ? target : null;
}

/**
 * Ordering by a related row's field, or by how many related rows there are,
 * lets rows no scope was applied to decide the order of the answer. Nothing
 * in the app orders that way, so it is refused rather than scoped.
 */
export function assertNoRelationOrderBy(model: string, orderBy: unknown): void {
  if (orderBy === undefined || orderBy === null) return;
  const { relations } = fieldsOf(model);
  for (const part of Array.isArray(orderBy) ? orderBy : [orderBy]) {
    if (!isPlainObject(part)) continue;
    for (const key of Object.keys(part)) {
      if (relations.has(key)) {
        throw new TenantAccessError(
          "unknown_relation_shape",
          `Ordering ${model} by its relation ${key} is not permitted`,
        );
      }
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

function refuse(model: string, key: string, reason: string): never {
  throw new TenantAccessError(
    "unknown_relation_shape",
    `Relation filter ${model}.${key} in where ${reason}`,
  );
}

function onlyKeys(value: Record<string, unknown>, allowed: Set<string>) {
  return Object.keys(value).every((key) => allowed.has(key));
}

async function scopeRelationFilter(
  model: string,
  key: string,
  relation: RelationField,
  value: unknown,
  scopeFor: RelationScopeFor,
): Promise<unknown> {
  // `supplier: null` asks whether the foreign key is empty: no row is read.
  if (value === null || value === undefined) return value;
  if (!MERCHANT_MODEL_SET.has(relation.target)) {
    refuse(
      model,
      key,
      `reaches ${relation.target}, which is not merchant data`,
    );
  }
  if (!isPlainObject(value)) refuse(model, key, "is not an object");
  // An empty filter reads no row; Prisma treats it as no condition.
  if (Object.keys(value).length === 0) return value;

  const target = relation.target as MerchantOwnedModel;
  const scope = twoValuedScope(target, await scopeFor(target)) as Record<
    string,
    unknown
  >;
  const inScope = async (filter: unknown) =>
    mergeWhere(
      await scopeWhereRelationFilters(target, filter, scopeFor),
      scope,
    );

  if (relation.many) {
    if (!onlyKeys(value, TO_MANY_KEYS)) {
      refuse(model, key, "must use some, every or none");
    }
    const out: Record<string, unknown> = {};
    for (const [quantifier, filter] of Object.entries(value)) {
      if (filter === undefined) continue;
      if (!isPlainObject(filter)) {
        refuse(model, key, `has an invalid ${quantifier}`);
      }
      out[quantifier] =
        quantifier === "every"
          ? {
              // Rows outside the scope pass whatever they hold.
              OR: [
                { NOT: scope },
                await scopeWhereRelationFilters(target, filter, scopeFor),
              ],
            }
          : await inScope(filter);
    }
    return out;
  }

  const hasQuantifier = Object.keys(value).some((k) => TO_ONE_KEYS.has(k));
  if (!hasQuantifier) return inScope(value);
  if (!onlyKeys(value, TO_ONE_KEYS)) {
    refuse(model, key, "mixes is or isNot with other keys");
  }
  const out: Record<string, unknown> = {};
  for (const [quantifier, filter] of Object.entries(value)) {
    if (filter === null || filter === undefined) {
      out[quantifier] = filter;
    } else if (isPlainObject(filter)) {
      out[quantifier] = await inScope(filter);
    } else {
      refuse(model, key, `has an invalid ${quantifier}`);
    }
  }
  return out;
}

/**
 * Returns `where` with the tenant scope of the related model inside every
 * relation filter, at any depth and under `AND`, `OR` and `NOT`. Scalar
 * filters are returned as they are. Call it on the caller's `where` before
 * the model's own scope is merged in.
 */
export async function scopeWhereRelationFilters(
  model: string,
  where: unknown,
  scopeFor: RelationScopeFor,
): Promise<unknown> {
  if (!isPlainObject(where)) return where;
  const { relations } = fieldsOf(model);

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(where)) {
    if (LOGICAL_KEYS.has(key)) {
      out[key] = Array.isArray(value)
        ? await Promise.all(
            value.map((part) =>
              scopeWhereRelationFilters(model, part, scopeFor),
            ),
          )
        : await scopeWhereRelationFilters(model, value, scopeFor);
      continue;
    }
    const relation = relations.get(key);
    out[key] = relation
      ? await scopeRelationFilter(model, key, relation, value, scopeFor)
      : value;
  }
  return out;
}
