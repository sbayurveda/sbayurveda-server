// Sends one plain email through the shop's own mailbox.
//
// Written against the SMTP protocol directly because this server must not gain
// a dependency: one missing package once took payments offline for days.

import net from "net";
import tls from "tls";
import crypto from "crypto";

const TIMEOUT_MS = 15000;

const settings = () => ({
  host: process.env.MAIL_HOST || "smtp.hostinger.com",
  port: Number(process.env.MAIL_PORT || 465),
  user: process.env.MAIL_USER || "",
  pass: process.env.MAIL_PASS || "",
});

export const mailConfigured = () => Boolean(settings().user && settings().pass);

// Strict on purpose: the address is written into the conversation with the mail
// server, so a line break or bracket in it could smuggle in other commands.
export function emailAddress(raw) {
  const v = String(raw || "").trim().toLowerCase();
  return v.length <= 254 && /^[a-z0-9._%+'-]+@([a-z0-9-]+\.)+[a-z]{2,}$/.test(v) ? v : "";
}

export function sendMail({ to, subject, text }) {
  const { host, port, user, pass } = settings();
  const address = emailAddress(to);
  if (!user || !pass) return Promise.reject(new Error("Email is not set up on the server yet."));
  if (!address) return Promise.reject(new Error("That isn't an email address."));

  const message = [
    `From: SB Ayurveda <${user}>`,
    `To: <${address}>`,
    `Subject: ${String(subject).replace(/[\r\n]+/g, " ")}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${crypto.randomUUID()}@${user.split("@")[1]}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "Auto-Submitted: auto-generated",
    "",
    Buffer.from(text, "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n"),
  ].join("\r\n");

  const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
  // What we say, and the reply that means "go on".
  const steps = [
    [null, 220],
    ["EHLO sbayurveda.com", 250],
    ["AUTH LOGIN", 334],
    [b64(user), 334],
    [b64(pass), 235],
    [`MAIL FROM:<${user}>`, 250],
    [`RCPT TO:<${address}>`, 250],
    ["DATA", 354],
    [`${message}\r\n.`, 250],
  ];

  return new Promise((resolve, reject) => {
    // Unencrypted only towards this same machine, which is how the tests run.
    const socket = host === "127.0.0.1" ? net.connect(port, host) : tls.connect({ host, port, servername: host });
    let buffer = "";
    let step = 0;
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) socket.destroy();
      else socket.end("QUIT\r\n");
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error("The mail server did not answer in time.")), TIMEOUT_MS);

    socket.setEncoding("utf8");
    socket.on("error", (err) => finish(new Error(`Mail server connection failed: ${err.code || err.message}`)));
    socket.on("close", () => finish(new Error("The mail server closed the connection.")));
    socket.on("data", (chunk) => {
      // It still says goodbye after we have finished. An error thrown in here
      // would stop the whole server, payments included.
      if (done) return;
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!/^\d{3}( |$)/.test(line)) continue; // "250-..." means more lines follow
        if (Number(line.slice(0, 3)) !== steps[step][1]) {
          // Never the command: two of them are the mailbox's name and password.
          return finish(new Error(`The mail server refused at step ${step}: ${line.slice(0, 160)}`));
        }
        step += 1;
        if (step === steps.length) return finish();
        socket.write(`${steps[step][0]}\r\n`);
      }
    });
  });
}
