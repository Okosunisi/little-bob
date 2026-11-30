// Fires many simultaneous requests at the same alias and at the generator.
// Expect: exactly ONE alias request wins (201), the rest get 409; generated codes are all unique.
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const post = (body) =>
  fetch(`${BASE}/api/shorten`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));

(async () => {
  const alias = 'race' + Date.now().toString(36);
  const aliasRes = await Promise.all(Array.from({ length: 50 }, () => post({ url: 'https://example.com/a', alias })));
  const wins = aliasRes.filter((r) => r.status === 201).length;
  const conflicts = aliasRes.filter((r) => r.status === 409).length;
  console.log(`Same alias x50 -> ${wins} created, ${conflicts} conflicts`);

  const genRes = await Promise.all(Array.from({ length: 200 }, (_, i) => post({ url: `https://example.com/${i}` })));
  const codes = genRes.map((r) => r.body.code);
  console.log(`Generated x200 -> ${new Set(codes).size} unique codes`);

  const ok = wins === 1 && conflicts === 49 && new Set(codes).size === 200;
  console.log(ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
})();
