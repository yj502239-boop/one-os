import { RESOURCES } from './src/core/resources';
const all = RESOURCES;
const half = Number(process.argv[2] || 0);
for (const r of all.slice(half ? 0 : 7, half ? 7 : 15)) {
  const f = Object.entries(r.fields).map(([k,v]: any) => `${k}:${v.type}${v.required?'': '?'}${v.options?`[${v.options.join('|')}]`:''}${v.ref?`->${v.ref}`:''}`).join(', ');
  console.log(`${r.name} | ${r.label} | ${r.module} | search=${(r.searchFields||[]).join(',')} | ${f}`);
}
