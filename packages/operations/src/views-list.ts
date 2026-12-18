/** `views.list.v1`: one page of the bundle's registered Views, over the store. */
import { compareCodeUnits } from "@superbee/core/code-unit-order";
import { meaningfulChangeTimeValue } from "@superbee/core/meaningful-change-time";
import { mutationActorFromFrontmatter } from "@superbee/core/mutation-attribution";
import {
  PAGE_REGISTRY_PREFIX,
  VIEW_REGISTRY_PREFIX,
  parseRegistration,
  resolveDeclaredAccess,
} from "@superbee/core/page";
import type { HeadResult, StorageBackend } from "@superbee/core/storage";
import { defineOperation, type OperationContext } from "./operation.js";
import { queryLimitedHeads } from "./query-heads.js";
import { checkActive } from "./run.js";
import {
  VIEW_DESCRIPTION_MAX,
  VIEW_LABEL_MAX,
  VIEW_PRESENTATIONS,
  VIEW_TITLE_MAX,
  viewsListContract,
  type ViewRow,
} from "./views-list-contract.js";

export interface ViewsListPorts {
  readonly store: StorageBackend;
}

/** A trimmed, non-empty string within `max` characters, else undefined. */
function label(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : undefined;
}

/** The row for a head Core's registration rule accepts (`parseRegistration`), else undefined. The
 * entry it names is not read: whether its bytes run is checked when the View opens. */
function rowOf(head: HeadResult): ViewRow | undefined {
  const registration = parseRegistration(head.id, head.frontmatter);
  if (!registration) return undefined;
  const { frontmatter } = head;
  const title = label(frontmatter.title, VIEW_TITLE_MAX);
  const description = label(frontmatter.description, VIEW_DESCRIPTION_MAX);
  const presentation = VIEW_PRESENTATIONS.find((value) => value === frontmatter.presentation);
  const actor = label(mutationActorFromFrontmatter(frontmatter), VIEW_LABEL_MAX);
  const timestamp = label(meaningfulChangeTimeValue(frontmatter), VIEW_LABEL_MAX);
  return {
    registryId: registration.id,
    version: head.version,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    access: resolveDeclaredAccess(frontmatter),
    ...(presentation ? { presentation } : {}),
    ...(actor ? { actor } : {}),
    ...(timestamp ? { timestamp } : {}),
  };
}

/** Both registry prefixes share a single order. Local launchers need the complete result. */
export async function selectViews(store: StorageBackend, context: OperationContext, after?: string): Promise<ViewRow[]> {
  // A registration lives under one of the two registry prefixes, so only those are read. A
  // document there whose frontmatter does not parse is no registration and is left out.
  const heads: HeadResult[] = [];
  for (const prefix of [VIEW_REGISTRY_PREFIX, PAGE_REGISTRY_PREFIX]) {
    heads.push(
      ...(await queryLimitedHeads(
        store,
        { type: "View", prefix },
        "all",
        () => checkActive(context),
        "id",
        () => {},
        { after },
      )),
    );
  }
  const rows = heads
    .flatMap((head) => rowOf(head) ?? [])
    .sort((a, b) => compareCodeUnits(a.registryId, b.registryId));
  checkActive(context);
  return rows;
}

export const viewsList = defineOperation(
  viewsListContract,
  async ({ store }: ViewsListPorts, { after, limit }, context) => {
    const rows = await selectViews(store, context, after);
    const views = rows.slice(0, limit);
    return {
      views,
      ...(rows.length > limit ? { next: views[views.length - 1]!.registryId } : {}),
    };
  },
);
