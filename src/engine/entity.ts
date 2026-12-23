// Entity files: each feature declares the entities it owns, and one config
// merges them. The entity value carries its row type.
//
// Example:
//   export const orders = defineEntity("orders", { fields, policies });
//   const cfg = defineConfig({ jwt, entities: [orders, orderLines] });
//   type DB = DbOf<typeof cfg>;

import type { Cfg, EntityDef, FieldDef, Hooks, RowOf } from "./types.ts";
import type { TxStore } from "./store.ts";

type Fields = Record<string, FieldDef>;

/** An entity with its name, as `defineEntity` returns it. */
export type Entity<
  N extends string = string,
  F extends Fields = Fields,
  T extends boolean = boolean,
> = Omit<EntityDef, "fields" | "hooks" | "timestamps"> & {
  name: N;
  fields: F;
  hooks?: Hooks<any>;
  timestamps?: T;
};

/** The DB type of a list of entities: row types keyed by entity name. */
export type DbOfList<E extends readonly Entity[]> = {
  [X in E[number] as X["name"]]: RowOf<X>;
};

export type EntityConfig<E extends readonly Entity[]> = Omit<Cfg, "entities"> & {
  entities: { [X in E[number] as X["name"]]: X };
};

/** What an entity's hooks see: the entity itself plus whatever it `uses`. */
type HookStore<
  N extends string,
  F extends Fields,
  U extends readonly Entity[],
  T extends boolean,
> = TxStore<DbOfList<U> & { [K in N]: RowOf<Entity<K, F, T>> }>;

export function defineEntity<
  N extends string,
  F extends Fields,
  const U extends readonly Entity[] = [],
  const T extends boolean = false,
>(
  name: N,
  def: Omit<EntityDef, "fields" | "hooks" | "uses" | "timestamps"> & {
    fields: F;
    uses?: U;
    hooks?: Hooks<HookStore<N, F, U, T>>;
    timestamps?: T;
  },
): Entity<N, F, T> {
  return { ...def, name, uses: def.uses ?? [] };
}

/** Merge entity files into one config. Throws on names that clash or lead nowhere. */
export function defineConfig<const E extends readonly Entity[]>(
  input: Omit<Cfg, "entities"> & { entities: E },
): EntityConfig<E> {
  const entities: Record<string, Entity> = {};
  input.entities.forEach((entity, i) => {
    const { name, policies, relations } = entity;
    if (Object.hasOwn(entities, name)) {
      const first = input.entities.findIndex((e) => e.name === name);
      throw new Error(
        `duplicate entity name '${name}': ${locate(input.entities[first]!, first)} and ${locate(entity, i)}`,
      );
    }
    // Copied, so changing one config never reaches the entity file or another config.
    entities[name] = {
      ...entity,
      policies: { ...policies },
      ...(relations && { relations: { ...relations } }),
    };
  });
  checkTargets(entities, input.routes ?? []);
  return { ...input, entities: entities as EntityConfig<E>["entities"] };
}

const locate = (entity: Entity, index: number) =>
  `entities[${index}] (fields: ${Object.keys(entity.fields).join(", ")})`;

function checkTargets(entities: Record<string, Entity>, routes: NonNullable<Cfg["routes"]>): void {
  const check = (from: string, target: string) => {
    if (Object.hasOwn(entities, target)) return;
    throw new Error(`${from} '${target}', which is not an entity in this config`);
  };
  for (const [name, entity] of Object.entries(entities)) {
    for (const [relName, rel] of Object.entries(entity.relations ?? {})) {
      check(`entity '${name}' relation '${relName}' targets`, rel.target);
    }
    for (const used of entity.uses ?? []) check(`entity '${name}' uses`, used.name);
  }
  for (const route of routes) {
    for (const used of route.uses ?? []) check(`route '${route.method} ${route.path}' uses`, used.name);
  }
}
