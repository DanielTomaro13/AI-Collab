import express from 'express';
import { allTools, lend, giveBack } from './store.js';

const app = express();
app.use(express.urlencoded({ extended: false }));

app.get('/', (req, res) => {
  const rows = allTools().map((t) => `<li>${t.name}: ${t.lentTo ? `with ${t.lentTo} until ${t.due}` : 'in the shed'}</li>`);
  res.send(`<h1>Tool shed</h1><ul>${rows.join('')}</ul>`);
});
app.post('/lend', (req, res) => {
  const ok = lend(req.body.id, req.body.name, req.body.mail);
  res.status(ok ? 200 : 409).send(ok ? 'Yours for 7 days.' : 'Somebody else has it.');
});
app.post('/back', (req, res) => {
  giveBack(req.body.id);
  res.send('Thank you.');
});
app.listen(4000);
