// A stand-in for the TestChimp ingest API so you can try the example without an account.
// Prints what the reporter uploads. Run: node scripts/fake-ingest.mjs 4399
// then: TESTCHIMP_API_KEY=local TESTCHIMP_INGRESS_URL=http://127.0.0.1:4399 TESTCHIMP_CODE_COVERAGE=1 npx playwright test
import http from 'node:http';
import fs from 'node:fs';

const port = Number(process.argv[2] || 4399);
const out = process.env.FAKE_INGEST_LOG || 'ingest-log.jsonl';

http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let json;
      try { json = JSON.parse(body); } catch { json = undefined; }
      fs.appendFileSync(out, JSON.stringify({ method: req.method, url: req.url, body: json }) + '\n');
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
  })
  .listen(port, '127.0.0.1', () => console.log(`fake ingest on ${port}, logging to ${out}`));
