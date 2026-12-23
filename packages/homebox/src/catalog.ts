import {z} from 'zod'
import type {HomeboxClient} from './client.ts'

/** Between the parts of a location's or a tag's path. */
export const SEPARATOR = ' > '
export const NIL = '00000000-0000-0000-0000-000000000000'

const Type = z.object({
  id: z.string(),
  name: z.string(),
  isLocation: z.boolean(),
  defaultTemplateId: z.string().nullish(),
})
const Tag = z.object({
  id: z.string(),
  name: z.string(),
  parentId: z.string().nullish(),
})
interface TreeNode {
  id: string
  name: string
  children: TreeNode[]
}
const TreeNode: z.ZodType<TreeNode> = z.object({
  id: z.string(),
  name: z.string(),
  children: z
    .array(z.lazy(() => TreeNode))
    .nullish()
    .transform((children) => children ?? []),
}) as z.ZodType<TreeNode>

export interface ThingType {
  id: string
  name: string
  isLocation: boolean
  templateId?: string
}

/** A tag or a location: something with a name, and a path of names above it. */
export interface Named {
  id: string
  path: string[]
}

/** Every type, tag and location, by id. Things are read on demand. */
export interface Catalog {
  types: ThingType[]
  tags: Map<string, Named>
  locations: Map<string, Named>
  /** Names of the things that hold others, by id, as they are met. */
  things: Map<string, string>
}

export async function loadCatalog(client: HomeboxClient): Promise<Catalog> {
  const [types, tags, tree] = await Promise.all([
    client.request('GET', 'entity-types'),
    client.request('GET', 'tags'),
    client.request('GET', 'entities/tree'),
  ])
  const locations = new Map<string, Named>()
  const walk = (nodes: TreeNode[], above: string[]): void => {
    for (const node of nodes) {
      const path = [...above, node.name]
      locations.set(node.id, {id: node.id, path})
      walk(node.children, path)
    }
  }
  walk(z.array(TreeNode).parse(tree), [])

  const raw = new Map(
    z
      .array(Tag)
      .parse(tags)
      .map((tag) => [tag.id, tag])
  )
  const tagPath = (id: string, seen: string[] = []): string[] => {
    const tag = raw.get(id)
    if (tag === undefined || seen.includes(id)) return []
    const above =
      tag.parentId == null || tag.parentId === NIL
        ? []
        : tagPath(tag.parentId, [...seen, id])
    return [...above, tag.name]
  }

  return {
    types: z
      .array(Type)
      .parse(types)
      .map((type) => ({
        id: type.id,
        name: typeName(type.name),
        isLocation: type.isLocation,
        ...(type.defaultTemplateId == null || type.defaultTemplateId === NIL
          ? {}
          : {templateId: type.defaultTemplateId}),
      })),
    tags: new Map([...raw.keys()].map((id) => [id, {id, path: tagPath(id)}])),
    locations,
    things: new Map(),
  }
}

/** The built-in types are named by translation key: `global.item` is Item. */
export function typeName(name: string): string {
  const key = /^global\.(.)(.*)$/.exec(name)
  return key === null ? name : `${key[1]?.toUpperCase()}${key[2]}`
}

/** The field names of each type's template, by type id. */
export async function templateFields(
  client: HomeboxClient,
  catalog: Catalog
): Promise<Map<string, string[]>> {
  const Template = z.object({
    fields: z.array(z.object({name: z.string()})).nullish(),
  })
  const fields = new Map<string, string[]>()
  for (const {id, templateId} of catalog.types) {
    if (templateId === undefined) continue
    const template = Template.parse(
      await client.request('GET', `templates/${templateId}`)
    )
    fields.set(
      id,
      (template.fields ?? []).map((field) => field.name)
    )
  }
  return fields
}

/** What `homebox list` prints. */
export async function summarize(
  client: HomeboxClient,
  catalog: Catalog
): Promise<unknown> {
  const fields = await templateFields(client, catalog)
  return {
    types: catalog.types.map(({id, name}) => ({
      name,
      ...(fields.has(id) ? {fields: fields.get(id)} : {}),
    })),
    tags: paths(catalog.tags),
    locations: paths(catalog.locations),
  }
}

function paths(named: Map<string, Named>): string[] {
  return [...named.values()]
    .map((item) => item.path.join(SEPARATOR))
    .sort((a, b) => a.localeCompare(b))
}

export function findType(catalog: Catalog, name: string): ThingType {
  const wanted = name.trim().toLowerCase()
  const found = catalog.types.find((type) => type.name.toLowerCase() === wanted)
  if (found === undefined) {
    throw new Error(
      `no type ${JSON.stringify(name)}; the types are ${catalog.types.map((type) => type.name).join(', ')}`
    )
  }
  return found
}

/**
 * One tag or location, by the end of its path: `Dressing`, or
 * `Bedroom > Dressing` when several are named Dressing. A full path wins over
 * a longer path that ends the same way.
 */
export function findNamed(
  kind: 'tag' | 'location',
  all: Map<string, Named>,
  text: string
): Named {
  const wanted = text.split('>').map((part) => part.trim().toLowerCase())
  const ends = [...all.values()].filter((item) => {
    const path = item.path.map((part) => part.trim().toLowerCase())
    return (
      wanted.length <= path.length &&
      wanted.every((part, i) => part === path[path.length - wanted.length + i])
    )
  })
  const full = ends.filter((item) => item.path.length === wanted.length)
  const [found, ...others] = full.length > 0 ? full : ends
  if (found === undefined) {
    throw new Error(
      `no ${kind} ${JSON.stringify(text)}; homebox list prints them all`
    )
  }
  if (others.length > 0) {
    throw new Error(
      `several ${kind}s are named ${JSON.stringify(text)}; give more of the path: ${[found, ...others].map((item) => item.path.join(SEPARATOR)).join(', ')}`
    )
  }
  return found
}

/** The location and every location below it. */
export function below(catalog: Catalog, location: Named): string[] {
  return [...catalog.locations.values()]
    .filter((item) => location.path.every((part, i) => part === item.path[i]))
    .map((item) => item.id)
}
