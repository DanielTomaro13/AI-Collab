import nodemailer from 'nodemailer';
import { allTools } from './store.js';

const post = nodemailer.createTransport(process.env.SHED_MAIL);
const today = new Date().toISOString().slice(0, 10);

for (const tool of allTools().filter((t) => t.due && t.due < today)) {
  await post.sendMail({ to: tool.mail, subject: `Please bring back: ${tool.name}`, text: `It was due on ${tool.due}.` });
}
