import { RESOURCES } from './src/core/resources';
for (const r of RESOURCES.slice(7)) {
  const f = Object.entries(r.fields).map(([k,v]: any) => `${k}:${v.type}${v.required?'': '?'}${v.options?`[${v.options.join('|')}]`:''}${v.ref?`->${v.ref}`:''}`).join(', ');
  console.log(`${r.name} | ${r.label} | ${r.module} | search=${(r.searchFields||[]).join(',')} | ${f}`);
}
