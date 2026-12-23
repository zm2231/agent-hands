import type { CDPClient } from "./cdp/types.js";

export interface IdCounter { next: number }

export async function currentDocument(cdp: CDPClient, sessionId: string): Promise<string | undefined> {
  const { frameTree } = await cdp.send("Page.getFrameTree", {}, sessionId) as { frameTree?: { frame?: { loaderId?: string } } };
  return frameTree?.frame?.loaderId;
}

export class ElementRefs {
  private readonly nodes = new Map<number, number>();
  private readonly ids = new Map<number, number>();
  private document: string | undefined;

  constructor(private readonly counter: IdCounter = { next: 1 }) {}

  get size(): number {
    return this.nodes.size;
  }

  enter(document: string | undefined): void {
    if (document !== this.document) this.clear();
    this.document = document;
  }

  idFor(backendNodeId: number): number {
    const known = this.ids.get(backendNodeId);
    if (known !== undefined) return known;
    const id = this.counter.next++;
    this.ids.set(backendNodeId, id);
    this.nodes.set(id, backendNodeId);
    return id;
  }

  async node(cdp: CDPClient, sessionId: string, id: number): Promise<number> {
    const node = this.nodes.get(id);
    if (node === undefined) throw new Error(`Unknown element id ${id}; run open again and use a current element id.`);
    // Chrome reuses node numbers between pages, so an old id could name another page's element.
    if (await currentDocument(cdp, sessionId) !== this.document) {
      throw new Error(`Element id ${id} is from a page this tab has left; run open again and use a current element id.`);
    }
    return node;
  }

  clear(): void {
    this.nodes.clear();
    this.ids.clear();
  }
}
