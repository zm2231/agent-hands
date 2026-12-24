type Fields = Record<string, unknown>;

export const NAMING = ["role", "name", "label", "test_id", "exact"];

const WAYS = ["ref", "selector", "role", "label", "test_id"];
const REF = /^(?:f\d+)?e\d+$/;
const quoted = (value: unknown) => JSON.stringify(String(value));

export function checkNaming(fields: Fields): void {
  const ways = WAYS.filter((way) => fields[way] !== undefined);
  if (ways.length > 1) throw new Error(`Name the element one way, not by ${ways.join(" and ")}.`);
  if (fields.name !== undefined && fields.role === undefined) throw new Error('name goes with role, such as "role":"button","name":"Save".');
  if (fields.exact !== undefined && fields.name === undefined && fields.label === undefined) throw new Error("exact goes with name or label.");
}

export function checkWait(fields: Fields): void {
  const given = [...WAYS, "text", "url", "expression", "ms"].filter((way) => fields[way] !== undefined);
  if (given.length > 1) throw new Error(`Wait for one thing at a time, not ${given.join(" and ")}. Use one wait after another.`);
}

export function checkScreenshot({ compare, max_changed: most }: Fields): void {
  if (most !== undefined && compare === undefined) throw new Error("max_changed goes with compare, the earlier screenshot.");
  if (most !== undefined && !(Number(most) >= 0 && Number(most) <= 100)) throw new Error("max_changed is a percentage, 0 to 100.");
}

export function bySelector(fields: Fields): Fields {
  const { role, name, label, test_id: testId, exact, ...rest } = fields;
  const match = exact === true ? "s" : "i";
  if (role !== undefined) {
    const attribute = String(name).replace(/["\\]/g, "\\$&");
    return { ...rest, selector: `internal:role=${String(role)}${name === undefined ? "" : `[name="${attribute}"${match}]`}` };
  }
  if (label !== undefined) return { ...rest, selector: `internal:label=${quoted(label)}${match}` };
  if (testId !== undefined) return { ...rest, selector: `internal:testid=[data-testid="${String(testId).replace(/["\\]/g, "\\$&")}"s]` };
  return rest;
}

export function describeElement({ ref, selector, role, name, label, test_id: testId }: Fields): string | undefined {
  if (role !== undefined) return name === undefined ? String(role) : `${String(role)} ${quoted(name)}`;
  if (label !== undefined) return `the field labelled ${quoted(label)}`;
  if (testId !== undefined) return `test ID ${quoted(testId)}`;
  return (ref ?? selector) as string | undefined;
}

export const elementOf = (text: string): { ref: string } | { selector: string } => REF.test(text) ? { ref: text } : { selector: text };
