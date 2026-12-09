/** The pre-rolled dice of a turn on the default system: one d20 for each check. */
export function pool(...values) {
  return values.map((value) => ({ rolls: [value] }));
}
