const matcher = /...\(([^;{}]*?)\).../dg;
const braceSafe = /[^{]/;
const api = { normalize: (value) => value.replace(/\/$/, '') };

function first() {
  return matcher.test(braceSafe);
}

export function second() {
  return api.normalize(String(first()));
}
