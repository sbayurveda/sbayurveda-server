/**
 * What a signed-in customer keeps in My Account: their name and the addresses
 * they saved themselves. Kept by mobile number (or email for an email
 * sign-in) in one small file next to the order copy.
 */

import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";

const FILE = path.join(process.env.STORE_DIR || path.join(os.tmpdir(), "sba-store"), "account-profiles.json");
export const MAX_SAVED = 10;

const fail = (message) => Object.assign(new Error(message), { status: 400 });
const text = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const keyOf = (session) => (session.phone ? `p:${session.phone}` : session.email ? `e:${session.email}` : "");

/** A name as the customer typed it, or an error saying what is wrong. */
export function cleanName(value) {
  const name = text(value, 60);
  if (name.length < 2 || !/\p{L}/u.test(name)) throw fail("Please enter your name.");
  return name;
}

/** An address from the form, checked the same way checkout checks it. */
export function cleanAddress(a = {}) {
  const out = {
    name: text(a.name, 60),
    phone: String(a.phone ?? "").replace(/\D/g, "").slice(-10),
    flatBuilding: text(a.flatBuilding, 120),
    area: text(a.area, 120),
    landmark: text(a.landmark, 80),
    city: text(a.city, 60),
    state: text(a.state, 60),
    pincode: String(a.pincode ?? "").replace(/\D/g, ""),
  };
  if (out.name.length < 2) throw fail("Please enter the receiver's name.");
  if (!/^[6-9]\d{9}$/.test(out.phone)) throw fail("Please enter a valid 10-digit mobile number.");
  if (out.flatBuilding.length < 3) throw fail("Please enter the house or flat number and building.");
  if (out.city.length < 2) throw fail("Please enter the city.");
  if (!out.state) throw fail("Please choose the state.");
  if (!/^[1-9]\d{5}$/.test(out.pincode)) throw fail("Please enter a valid 6-digit pincode.");
  return out;
}

function read(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

export function createProfiles(file = FILE) {
  const all = read(file);

  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      console.error(`profiles: could not save: ${err.message}`);
      throw Object.assign(new Error("We couldn't save that. Please try again."), { status: 503 });
    }
  }

  function mine(session, create = false) {
    const key = keyOf(session);
    if (!key) throw Object.assign(new Error("Please sign in again."), { status: 401 });
    if (!all[key] && create) all[key] = { name: "", addresses: [] };
    return all[key] || { name: "", addresses: [] };
  }

  return {
    get: (session) => (keyOf(session) ? mine(session) : { name: "", addresses: [] }),

    setName(session, name) {
      mine(session, true).name = cleanName(name);
      save();
    },

    /** Adds an address, or replaces the one with this id. */
    saveAddress(session, input) {
      const p = mine(session, true);
      const address = cleanAddress(input);
      const at = input.id ? p.addresses.findIndex((x) => x.id === input.id) : -1;
      if (input.id && at < 0) throw Object.assign(new Error("This address was already removed."), { status: 404 });
      if (at < 0 && p.addresses.length >= MAX_SAVED) throw fail(`You can save up to ${MAX_SAVED} addresses. Please remove one first.`);
      const id = at >= 0 ? p.addresses[at].id : crypto.randomBytes(6).toString("hex");
      const entry = { id, ...address, isDefault: Boolean(input.isDefault) || p.addresses.length === 0 || (at >= 0 && p.addresses[at].isDefault) };
      if (entry.isDefault) for (const x of p.addresses) x.isDefault = false;
      if (at >= 0) p.addresses[at] = entry;
      else p.addresses.push(entry);
      save();
      return entry;
    },

    removeAddress(session, id) {
      const p = mine(session);
      const gone = p.addresses.find((x) => x.id === id);
      if (!gone) return;
      p.addresses = p.addresses.filter((x) => x !== gone);
      if (gone.isDefault && p.addresses[0]) p.addresses[0].isDefault = true;
      save();
    },
  };
}
