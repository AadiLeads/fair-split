require("dotenv").config();
const express = require("express");
const cors = require("cors");

const app = express();
app.use(cors());
app.use(express.json({ limit: "20mb" }));
app.use(express.static("public"));

// ── logging helpers ──────────────────────────────────────────────────────────

const LINE_EQ   = "=".repeat(56);
const LINE_DASH = "-".repeat(56);

function section(title) { console.log("\n" + LINE_EQ + "\n" + title + "\n" + LINE_EQ); }
function sub(title)     { console.log(LINE_DASH + "\n" + title + "\n" + LINE_DASH); }
function kv(label, value, pad = 18) { console.log(`${label.padEnd(pad)}: ${value}`); }

// ── Paise helpers ─────────────────────────────────────────────────────────────

function toPaise(rupees)  { return Math.round((rupees || 0) * 100); }
function toRupees(paise)  { return (paise / 100).toFixed(2); }

// ── Name normalisation ────────────────────────────────────────────────────────

function normaliseName(name) {
  return (name || "").trim().toLowerCase().replace(/\s+/g, " ")
    .split(" ").map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

// ── Item name normalisation for fuzzy matching ────────────────────────────────

function normaliseItemName(name) {
  return (name || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\b(regular|large|small|medium|extra|special|fresh|hot|cold|veg|non)\b/g, "")
    .replace(/s\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function itemNamesMatch(a, b) {
  const na = normaliseItemName(a);
  const nb = normaliseItemName(b);
  return na === nb || na.includes(nb) || nb.includes(na);
}

// ── LRM in paise ─────────────────────────────────────────────────────────────

function distributePaise(totalPaise, weightsPaise) {
  totalPaise = Math.round(totalPaise);
  const sum  = weightsPaise.reduce((a, b) => a + b, 0);
  if (sum === 0 || totalPaise === 0) return weightsPaise.map(() => 0);

  const raw    = weightsPaise.map(w => (w / sum) * totalPaise);
  const floors = raw.map(Math.floor);
  let   rem    = totalPaise - floors.reduce((a, b) => a + b, 0);

  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => Math.abs(b.frac - a.frac) > 1e-9 ? b.frac - a.frac : a.i - b.i);

  const shares = [...floors];
  for (let k = 0; k < rem; k++) shares[order[k % order.length].i] += 1;
  return shares;
}

// ── Debt settlement ───────────────────────────────────────────────────────────

function settleDebts(people) {
  const creditors = people.filter(p => p.netPaise >  50).map(p => ({ name: p.name, net:  p.netPaise })).sort((a,b) => b.net - a.net);
  const debtors   = people.filter(p => p.netPaise < -50).map(p => ({ name: p.name, net: -p.netPaise })).sort((a,b) => b.net - a.net);

  const result = [];
  let i = 0, j = 0;
  while (i < debtors.length && j < creditors.length) {
    const pay = Math.min(debtors[i].net, creditors[j].net);
    if (pay > 50) result.push({ from: debtors[i].name, to: creditors[j].name, amount: Math.round(pay / 100) });
    debtors[i].net   -= pay;
    creditors[j].net -= pay;
    if (debtors[i].net   < 50) i++;
    if (creditors[j].net < 50) j++;
  }
  return result;
}

// ── Merge duplicate receipt items ─────────────────────────────────────────────

function mergeReceiptItems(items) {
  const merged   = [];
  const indexMap = {};
  for (const item of items) {
    const key = normaliseItemName(item.name || "");
    if (key === "") continue;
    if (indexMap[key] !== undefined) {
      merged[indexMap[key]].qty   += (item.qty   || 0);
      merged[indexMap[key]].price += (item.price || 0);
    } else {
      indexMap[key] = merged.length;
      merged.push({ ...item });
    }
  }
  return merged;
}

// ── Receipt column validation ─────────────────────────────────────────────────

function validateReceiptColumns(items) {
  const colFlags = [];
  const missingName  = items.filter(it => !it.name  || it.name.trim()  === "").length;
  const missingQty   = items.filter(it => !it.qty   || it.qty   <= 0).length;
  const missingPrice = items.filter(it => !it.price || it.price <= 0).length;
  if (missingName  > 0) colFlags.push(`${missingName} item(s) missing food name — receipt column "Item/Food Name" could not be read.`);
  if (missingQty   > 0) colFlags.push(`${missingQty} item(s) missing quantity — receipt column "Qty" could not be read.`);
  if (missingPrice > 0) colFlags.push(`${missingPrice} item(s) missing price/amount — receipt column "Amount/Cost" could not be read.`);
  return colFlags;
}

// ── Item-name fuzzy match ─────────────────────────────────────────────────────

function validateItemsAgainstReceipt(receipt, assignments) {
  const receiptNames  = (receipt.items || []).map(it => it.name || "");
  const assignedNames = new Set();
  Object.values(assignments).forEach(entries =>
    (entries || []).forEach(e => assignedNames.add((e.name || "").trim()))
  );

  const mismatched = [];
  assignedNames.forEach(name => {
    if (!receiptNames.some(rn => itemNamesMatch(rn, name))) mismatched.push(name);
  });

  return { mismatched, totalAssigned: assignedNames.size, receiptItemNames: receiptNames };
}

// ── Parse external tip from description ──────────────────────────────────────

function parseExternalTip(description) {
  return null;
}
// ── Parse tip WITH payer from description ────────────────────────────

function parseTipWithPayer(description) {
 
  return null;
}
// ── Detect bill modifications ─────────────────────────────────────────────────
function detectBillModifications(description, flags) {
  const mods = { serviceRemoved: false, taxRemoved: false, tipRule: null, externalTip: null, itemDiscounts: [] };

  // SERVICE removal only
  const servicePatterns = [/remov.*service\s+charge/i, /service\s+charge.*remov/i, /no\s+service\s+charge/i, /remove\s+(?:the\s+)?service\s+charge/i];
  if (servicePatterns.some(p => p.test(description))) mods.serviceRemoved = true;

  // GST/TAX removal only (NOT if "service tax" mentioned)
  const taxPatterns = [/remov.*\bgst\b/i, /\bgst\b.*remov/i, /no\s+gst/i, /remov.*(?:cgst|sgst)/i, /remov.*\b(?:income\s+)?tax\b/i];
  const hasServiceInContext = /service\s+tax|tax.*service|service.*tax/i.test(description);
  if (!hasServiceInContext && taxPatterns.some(p => p.test(description))) mods.taxRemoved = true;

  // TIP: Try with payer first
  const tipWithPayer = parseTipWithPayer(description);
  if (tipWithPayer) {
    mods.externalTip = tipWithPayer;
    if (tipWithPayer.payer) mods.tipRule = { type: "single", payer: tipWithPayer.payer };
  } else {
    const oldTip = parseExternalTip(description);
    if (oldTip) {
      if (oldTip.type === "mentioned_no_amount") flags.push("Tip mentioned but no amount provided — tip ignored.");
      else mods.externalTip = oldTip;
    }
  }

  // Tip rule detection if no payer found yet
  if (mods.externalTip && !mods.tipRule) {
    const equalPlus = description.match(/equally\s+except\s+(\w+)\s+(?:who\s+)?(?:gave|paid)\s+(?:₹|rs\.?\s*)(\d+)\s+(?:extra|more)/i);
    const single    = description.match(/(\w+)\s+(?:paid|gave|covered)\s+(?:the\s+)?(?:whole\s+)?tip/i);
    const allEqual  = /(?:all|everyone|we all)\s+(?:shared|paid|split).*tip|tip\s+(?:split|shared)\s+equally/i.test(description);

    if (equalPlus) mods.tipRule = { type: "equal_plus", extras: [{ name: normaliseName(equalPlus[1]), extra: parseInt(equalPlus[2]) }] };
    else if (single) mods.tipRule = { type: "single", payer: normaliseName(single[1]) };
    else if (allEqual) mods.tipRule = { type: "equal" };
    else { mods.tipRule = { type: "proportional" }; flags.push("No tip payer specified — tip shared proportionally."); }
  }

  // Item discounts
  const freeMatch = description.match(/(\w[\w\s]*?)\s+(?:was|is|were)\s+free/gi);
  const removeMatch = description.match(/remove\s+(\w[\w\s]*?)(?:\s*,|\s*\.|$)/gi);
  if (freeMatch) freeMatch.forEach(m => { const n = m.replace(/\s+(?:was|is|were)\s+free/i,"").trim(); if(n) mods.itemDiscounts.push({ item: n, type: "free" }); });
  if (removeMatch) removeMatch.forEach(m => { const n = m.replace(/^remove\s+/i,"").trim(); if(n) mods.itemDiscounts.push({ item: n, type: "remove" }); });

  return mods;
}

// ── Core split engine ─────────────────────────────────────────────────────────

function computeSplit(receipt, assignments, payments, people, assumptions, flags, billModifications) {

  // 1. Normalise person names
  const normalisedAssignments = {};
  for (const [rawName, entries] of Object.entries(assignments)) {
    const name = normaliseName(rawName);
    if (!normalisedAssignments[name]) normalisedAssignments[name] = [];
    normalisedAssignments[name].push(...(entries || []).map(e => ({
      ...e,
      shared_with: (e.shared_with || [rawName]).map(normaliseName)
    })));
  }
  const normPeople = people.map(normaliseName);

  const nameCount = {};
  normPeople.forEach(n => { nameCount[n] = (nameCount[n] || 0) + 1; });
  Object.entries(nameCount).forEach(([n, c]) => {
    if (c > 1) flags.push(`Ambiguous person reference: "${n}" appears ${c} times — please use distinct names.`);
  });
  const uniquePeople = [...new Set(normPeople)];

  // 2. Apply item-specific discounts / removals
  let items = [...receipt.items];
  for (const disc of (billModifications.itemDiscounts || [])) {
    const idx = items.findIndex(it => {
      const itNorm = normaliseItemName(it.name);
      const discNorm = normaliseItemName(disc.item);
      return itNorm === discNorm; // exact match
    });
    if (idx !== -1) {
      const it = items[idx];
      if (disc.type === "free") {
        assumptions.push(`"${it.name}" marked as free — price set to ₹0.`);
        items[idx] = { ...it, price: 0 };
      } else if (disc.type === "remove") {
        assumptions.push(`"${it.name}" excluded as requested.`);
        items.splice(idx, 1);
        for (const p of uniquePeople) {
          if (normalisedAssignments[p]) {
            normalisedAssignments[p] = normalisedAssignments[p].filter(e => !itemNamesMatch(e.name, disc.item));
          }
        }
      }
    } else {
      flags.push(`Item "${disc.item}" mentioned for discount/removal but not found on receipt.`);
    }
  }
  receipt = { ...receipt, items };

  // 3. Convert to paise
  let subtotalP  = toPaise(receipt.items.reduce((a, it) => a + (it.price || 0), 0));
  const discountP  = toPaise(receipt.discount  || 0);
  let   serviceP   = toPaise(receipt.service   || 0);
  const roundOffP  = toPaise(receipt.round_off || 0);
  let   taxP       = toPaise(receipt.tax       || 0);
  let   tipP       = toPaise(receipt.tip       || 0);

  const printedGTP = receipt.grand_total ? toPaise(receipt.grand_total) : null;

  // 4. External tip
  // 4. External tip (combine receipt + description)
  if (billModifications.externalTip) {
    const et = billModifications.externalTip;
    let extTipP = 0;
    if (et.type === "percent") {
      extTipP = Math.round(subtotalP * et.value / 100);
      assumptions.push(`Tip computed as ${et.value}% of subtotal: ₹${toRupees(extTipP)}.`);
    } else if (et.type === "absolute") {
      extTipP = toPaise(et.value);
    }
    if (extTipP > 0) {
      const receiptTipP = toPaise(receipt.tip || 0);
      if (extTipP > receiptTipP) {
        tipP = receiptTipP + extTipP;
        if (receiptTipP > 0) {
          assumptions.push(`Receipt tip ₹${receipt.tip} + description tip ₹${toRupees(extTipP)} = ₹${toRupees(tipP)}.`);
        } else {
          assumptions.push(`External tip ₹${toRupees(extTipP)} from description added to bill.`);
        }
      } else {
        tipP = extTipP;
        if (receiptTipP > 0) {
          assumptions.push(`Using description tip ₹${toRupees(extTipP)} (higher than receipt tip ₹${receipt.tip}).`);
        }
      }
      if (!billModifications.tipRule) {
        billModifications.tipRule = { type: "proportional" };
        assumptions.push("Tip shared proportionally across all diners (no payer specified).");
      }
    }
  }

  // 5. Apply bill modifications
  if (billModifications.serviceRemoved && serviceP > 0) {
    console.log("\nService charge removed as requested.");
    serviceP = 0;
  }
  if (billModifications.taxRemoved && taxP > 0) {
    console.log("\nGST/tax removed as requested.");
    taxP = 0;
  }

  // 6. Recompute grand total
  let grandTotalP = subtotalP - discountP + serviceP + taxP + roundOffP + tipP;

  const eqParts = [`₹${toRupees(subtotalP)}`];
  if (discountP)                          eqParts.push(`- ₹${toRupees(discountP)} (discount)`);
  if (billModifications.serviceRemoved)   eqParts.push(`+ ₹0 (service removed)`);
  else if (serviceP)                      eqParts.push(`+ ₹${toRupees(serviceP)} (service)`);
  if (billModifications.taxRemoved)       eqParts.push(`+ ₹0 (tax removed)`);
  else if (taxP)                          eqParts.push(`+ ₹${toRupees(taxP)} (GST)`);
  if (roundOffP)                          eqParts.push(`+ ₹${toRupees(roundOffP)} (round-off)`);
  if (tipP)                               eqParts.push(`+ ₹${toRupees(tipP)} (tip)`);
  eqParts.push(`= ₹${toRupees(grandTotalP)}`);
  console.log(`\nRecomputed total from modified bill:\n  ${eqParts.join("  ")}`);

  // 7. Cross-check printed total
    // 7. Cross-check printed total (handle bill modifications gracefully)
  if (printedGTP !== null) {
    const gap = printedGTP - grandTotalP;
    if (!billModifications.serviceRemoved && !billModifications.taxRemoved && !billModifications.externalTip) {
      if (Math.abs(gap) <= 200) {
        if (Math.abs(gap) > 0) {
          console.log(`  Printed total ₹${toRupees(printedGTP)} differs by ₹${toRupees(Math.abs(gap))} (${Math.abs(gap)} paise). Using computed.`);
          flags.push(`Printed grand total ₹${toRupees(printedGTP)} differs from computed ₹${toRupees(grandTotalP)} by ${Math.abs(gap)} paise (rounding).`);
        }
      } else if (taxP === 0 && gap > 200) {
        taxP        = gap;
        grandTotalP = subtotalP - discountP + serviceP + taxP + roundOffP + tipP;
        console.log(`\n⚠ Recovering GST ₹${toRupees(taxP)} incorrectly removed.`);
        assumptions.push(`GST ₹${toRupees(taxP)} recovered.`);
      } else if (Math.abs(gap) > 200) {
        flags.push(`Computed ₹${toRupees(grandTotalP)} ≠ printed ₹${toRupees(printedGTP)} — possible OCR error.`);
        grandTotalP = printedGTP;
      }
    } else if (Math.abs(gap) > 100) {
      console.log(`\nℹ Bill modified. Computed ₹${toRupees(grandTotalP)} ≠ printed ₹${toRupees(printedGTP)}.`);
      flags.push(`Bill modifications applied (service/GST removed) — using computed total.`);
    }
  }

  // 8. Whole-rupee target
  const grandTotalRupeesP = Math.round(grandTotalP / 100) * 100;
  const grandTotalRupees  = grandTotalRupeesP / 100;
  const subPaiseRemainder = grandTotalP - grandTotalRupeesP;

  // 9. Build person food subtotals
  // 9. Build person food subtotals
  const personSubP  = {};
  const personItems = {};
  uniquePeople.forEach(p => { personSubP[p] = 0; personItems[p] = []; });

  const receiptRowAlloc = receipt.items.map(it => ({ name: it.name, qty: it.qty || 1, allocated: 0 }));

  for (const person of uniquePeople) {
    for (const entry of (normalisedAssignments[person] || [])) {
      const qty    = entry.qty || 1;
      const totalP = toPaise(entry.price);
      const unitP  = totalP / qty;

      const sharedWith     = (entry.shared_with && entry.shared_with.length)
        ? entry.shared_with.map(normaliseName)
        : [person];
      const unitsPerPerson = qty / sharedWith.length;
      const costPerPersonP = unitsPerPerson * unitP;

      personSubP[person] += costPerPersonP;

      // Only the first person in shared_with increments the receipt row counter.
      // This ensures qty=2 shared by 2 people counts as 2 total, not 4.
      const isAllocationOwner = sharedWith[0] === person;
      if (isAllocationOwner) {
        const rowIdx = receiptRowAlloc.findIndex(r => {
  const rNorm = normaliseItemName(r.name);
  const eNorm = normaliseItemName(entry.name);
  return rNorm === eNorm; // exact match only
});
        if (rowIdx !== -1) receiptRowAlloc[rowIdx].allocated += qty;
      }

      const label = sharedWith.length > 1
        ? `${entry.name} (${unitsPerPerson % 1 === 0
            ? unitsPerPerson
            : unitsPerPerson.toFixed(2)}/${qty} units)`
        : qty > 1 ? `${entry.name} (${qty} units)` : entry.name;
      personItems[person].push(label);
    }
  }

  // 10. Allocation validation
  console.log("\nItem Allocation Validation:");
  let allocationError = false;

  for (let ri = 0; ri < receiptRowAlloc.length; ri++) {
    const row      = receiptRowAlloc[ri];
    const expected = row.qty;
    const actual   = row.allocated || 0;
    const diff     = actual - expected;
    const EPS      = 0.001;

    if (actual < EPS) {
      console.log(`  ⚠ "${row.name}": not assigned to anyone (${expected} unit(s) unassigned).`);
      flags.push(`Receipt item "${row.name}" was not assigned to anyone.`);
    } else if (diff > EPS) {
      console.log(`  ✗ "${row.name}": over-allocated — allocated ${actual.toFixed(3)}, receipt has ${expected}.`);
      flags.push(`Over-allocation: Allocated ${actual.toFixed(2)} units for "${row.name}" but receipt contains only ${expected}.`);
      allocationError = true;
    } else if (diff < -EPS) {
      const remaining = (-diff).toFixed(2);
      console.log(`  ⚠ "${row.name}": under-allocated — ${remaining} unit(s) remain unassigned.`);
      flags.push(`Under-allocation: ${remaining} unit(s) of "${row.name}" remain unassigned.`);
    } else {
      console.log(`  ✓ "${row.name}": allocated ${actual.toFixed(3)}/${expected}`);
    }
  }

  const personSubPInt   = {};
  uniquePeople.forEach(p => { personSubPInt[p] = Math.round(personSubP[p]); });
  const totalAllocatedP = uniquePeople.reduce((a, p) => a + personSubPInt[p], 0);

  console.log("\nFood Allocation Validation:");
  kv("Receipt Subtotal", `₹${toRupees(subtotalP)}`);
  kv("Allocated",        `₹${toRupees(totalAllocatedP)}`);
  kv("Difference",       `₹${toRupees(Math.abs(subtotalP - totalAllocatedP))}`);

  if (Math.abs(subtotalP - totalAllocatedP) > 100) {
    console.log("  ✗ ALLOCATION ERROR: allocated food cost ≠ receipt subtotal");
    allocationError = true;
  } else {
    console.log("  ✓ Food allocation matches receipt subtotal");
  }

  if (allocationError) throw new Error("Food allocation error: allocated items do not match the receipt subtotal. Please check the description.");

  // 11. Surcharge distribution
  const subtotalsArr    = uniquePeople.map(p => personSubPInt[p]);
  const discountSharesP = distributePaise(discountP, subtotalsArr);
  const taxSharesP      = distributePaise(taxP,      subtotalsArr);
  const serviceSharesP  = distributePaise(serviceP,  subtotalsArr);

  const roundOffSharesP = new Array(uniquePeople.length).fill(0);
  if (roundOffP !== 0) {
    roundOffSharesP[subtotalsArr.indexOf(Math.max(...subtotalsArr))] = roundOffP;
  }

  // 12. Tips
  const tipSharesP = new Array(uniquePeople.length).fill(0);
  if (tipP > 0 && billModifications.tipRule) {
    const rule = billModifications.tipRule;

    if (rule.type === "single") {
      const idx = uniquePeople.indexOf(normaliseName(rule.payer));
      if (idx !== -1) tipSharesP[idx] = tipP;
      else {
        flags.push(`Tip payer "${rule.payer}" not found among diners; tip shared proportionally.`);
        const shares = distributePaise(tipP, subtotalsArr.map(s => s || 1));
        shares.forEach((s, i) => { tipSharesP[i] = s; });
      }
    } else if (rule.type === "equal") {
      const shares = distributePaise(tipP, uniquePeople.map(() => 1));
      shares.forEach((s, i) => { tipSharesP[i] = s; });
    } else if (rule.type === "proportional") {
      const shares = distributePaise(tipP, subtotalsArr.map(s => s || 1));
      shares.forEach((s, i) => { tipSharesP[i] = s; });
    } else if (rule.type === "equal_plus") {
      const extraMap   = {};
      let   totalExtra = 0;
      (rule.extras || []).forEach(e => {
        const k = normaliseName(e.name);
        extraMap[k] = toPaise(e.extra);
        totalExtra += toPaise(e.extra);
      });
      const baseP  = Math.max(0, tipP - totalExtra);
      const shares = distributePaise(baseP, uniquePeople.map(() => 1));
      shares.forEach((s, i) => { tipSharesP[i] = s + (extraMap[uniquePeople[i]] || 0); });
    }

    console.log("\nTip Allocation:");
    uniquePeople.forEach((p, i) => console.log(`  ${p.padEnd(10)}: ₹${toRupees(tipSharesP[i])}`));
  }

  // 13. Exact per-person totals
  const exactTotalsP = uniquePeople.map((p, i) =>
    personSubPInt[p] + taxSharesP[i] + serviceSharesP[i]
    - discountSharesP[i] + roundOffSharesP[i] + tipSharesP[i]
  );

  // 14. Absorb sub-rupee paise remainder
  const absorberIdx = subtotalsArr.indexOf(Math.max(...subtotalsArr));
  if (subPaiseRemainder !== 0) {
    exactTotalsP[absorberIdx] -= subPaiseRemainder;
    assumptions.push(
      `Receipt total ₹${toRupees(grandTotalP)} rounded to ₹${grandTotalRupees}. ` +
      `${Math.abs(subPaiseRemainder)}-paise difference absorbed by ${uniquePeople[absorberIdx]}.`
    );
    console.log(`\n⚠ Sub-rupee remainder: ${Math.abs(subPaiseRemainder)} paise absorbed by ${uniquePeople[absorberIdx]}.`);
  }

  // 15. LRM
  const exactRupeeShares   = exactTotalsP.map(p => p / 100);
  const flooredRupeeShares = exactRupeeShares.map(Math.floor);
  const sumFloored         = flooredRupeeShares.reduce((a, b) => a + b, 0);
  let   wholeRupeeRem      = grandTotalRupees - sumFloored;

  const fracOrder = exactRupeeShares
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => Math.abs(b.frac - a.frac) > 1e-9 ? b.frac - a.frac : a.i - b.i);

  const finalRupees = [...flooredRupeeShares];
  if (wholeRupeeRem > 0) {
    console.log(`\nApplying Largest Remainder Method (${wholeRupeeRem} rupee(s) to distribute)...`);
    for (let k = 0; k < wholeRupeeRem && k < fracOrder.length; k++) {
      const w = fracOrder[k];
      finalRupees[w.i] += 1;
      console.log(`  +₹1 → ${uniquePeople[w.i]} (fractional remainder ${w.frac.toFixed(4)})`);
    }
    assumptions.push(`Final ₹${wholeRupeeRem} rupee(s) distributed to people with highest fractional remainders using Largest Remainder Method.`);
  }

  // 16. Payments
  const paidMap = {};
  payments.forEach(p => {
    const name = normaliseName(p.name);
    let   amt  = Math.round(p.amount || 0);
    if (payments.length === 1 && printedGTP !== null && Math.abs(toPaise(p.amount) - printedGTP) <= 200) {
      amt = grandTotalRupees;
    }
    paidMap[name] = (paidMap[name] || 0) + amt;
  });

  // 17. per_person
  const per_person = uniquePeople.map((p, i) => ({
    name:            p,
    items:           personItems[p],
    subtotal:        Math.round(personSubPInt[p]   / 100),
    discount_share:  Math.round(discountSharesP[i] / 100),
    tax_share:       Math.round(taxSharesP[i]      / 100),
    service_share:   Math.round(serviceSharesP[i]  / 100),
    tip_share:       Math.round(tipSharesP[i]      / 100),
    round_off_share: Math.round(roundOffSharesP[i] / 100),
    total:           finalRupees[i],
    paid:            paidMap[p] || 0
  }));

  // 18. Reconciliation
  const sumPersonTotals  = per_person.reduce((a, p) => a + p.total, 0);
  const matches_bill     = sumPersonTotals === grandTotalRupees;
  const totalPaid        = per_person.reduce((a, p) => a + p.paid, 0);
  const paidMatchesTotal = Object.keys(paidMap).length > 0 && Math.abs(totalPaid - grandTotalRupees) <= 1;

  console.log("\nFinal totals:");
  per_person.forEach(p => console.log(`  ${p.name.padEnd(12)}: ₹${p.total}`));
  console.log("");
  kv("Grand Total (exact)",   `₹${toRupees(grandTotalP)}`);
  kv("Grand Total (rounded)", `₹${grandTotalRupees}`);
  kv("Sum of person totals",  `₹${sumPersonTotals}`);
  console.log(matches_bill ? "\n✓ Reconciliation Successful" : "\n✗ Reconciliation Failed");

  const settle_up = settleDebts(per_person.map(p => ({ name: p.name, netPaise: (p.paid - p.total) * 100 })));

  return { per_person, grand_total: grandTotalRupees, grand_total_exact: parseFloat(toRupees(grandTotalP)),
    sum_of_person_totals: sumPersonTotals, matches_bill, settle_up, totalPaid, paidMatchesTotal };
}

// ── SYSTEM PROMPT ─────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are a receipt parser. Given a receipt image and a plain-English description of who had what, return ONLY valid JSON with no markdown fences, no explanation, nothing else.

Return exactly this shape:
{
  "receipt": {
    "restaurant": "string",
    "items": [{"name": "string", "qty": 1, "price": 100}],
    "subtotal": 1000,
    "service": 50,
    "tax": 55,
    "tip": 0,
    "discount": 0,
    "round_off": 0,
    "grand_total": 1105
  },
  "assignments": {
    "PersonName": [
      {"name": "Item Name", "qty": 1, "price": 100, "shared_with": ["PersonName"]}
    ]
  },
  "paid_by": [{"name": "PersonName", "amount": 300}],
  "bill_modifications": {
    "service_removed": false,
    "tax_removed": false,
    "tip_info": {
      "amount": null,
      "per_person": false,
      "rule": null
    }
  },
  "assumptions": [],
  "flags": [],
  "image_quality": "ok | blurry | unreadable"
}

═══════════════════════════════════════════════
ASSIGNMENTS — READ THIS SECTION VERY CAREFULLY
═══════════════════════════════════════════════

RULE 1 — "EACH HAD" MEANS INDIVIDUAL, NOT SHARED
─────────────────────────────────────────────────
"Dev and Nikhil each had a Chicken Biryani"
→ Dev individually ate ONE Chicken Biryani
→ Nikhil individually ate ONE Chicken Biryani
→ They are NOT sharing the same biryani

CORRECT OUTPUT:
"Dev":   [{"name":"Chicken Biryani","qty":2,"price":560,"shared_with":["Dev","Nikhil"]}]
"Nikhil":[{"name":"Chicken Biryani","qty":2,"price":560,"shared_with":["Dev","Nikhil"]}]

Because qty=2 on the receipt, unit_price=280. The engine divides cost per person using shared_with count.

WRONG OUTPUT (never do this):
"Dev": [{"name":"Chicken Biryani","qty":2,...}]
"Nikhil": []   ← WRONG — Nikhil must also have an entry

RULE 2 — ONLY USE shared_with WHEN DESCRIPTION EXPLICITLY SAYS:
────────────────────────────────────────────────────────────────
  shared / split / common / together / half each / divided / all had / everyone had / common to all

If description says "X and Y each had [item]" → they had SEPARATE portions. shared_with = [that person only].
If description says "X and Y shared [item]" → they split one portion. Both in shared_with.

RULE 3 — COMMON ITEMS (shared by a group or everyone)
──────────────────────────────────────────────────────
"Raita was common to all four" OR "Soft drinks were shared by everyone"
→ EVERY person in the group gets their own assignment entry for that item
→ ALL of them appear in shared_with

Example — 4 people (Dev, Nikhil, Anjali, Farah), Raita qty=2, price=₹120:
"Dev":    [{"name":"Raita","qty":2,"price":120,"shared_with":["Dev","Nikhil","Anjali","Farah"]}]
"Nikhil": [{"name":"Raita","qty":2,"price":120,"shared_with":["Dev","Nikhil","Anjali","Farah"]}]
"Anjali": [{"name":"Raita","qty":2,"price":120,"shared_with":["Dev","Nikhil","Anjali","Farah"]}]
"Farah":  [{"name":"Raita","qty":2,"price":120,"shared_with":["Dev","Nikhil","Anjali","Farah"]}]

The engine uses qty/len(shared_with) = 2/4 = 0.5 units per person → cost = 0.5 × 60 = ₹30 each.

RULE 4 — NEVER OMIT A PERSON
─────────────────────────────
If a person is mentioned with an item, that item MUST appear in their assignments key.
If a person is mentioned in the description but has nothing, include them with an empty array [].

WRONG:
"Dev":   [{...Chicken Biryani...}]
"Nikhil": []   ← If Nikhil had a Chicken Biryani, his entry MUST contain it

RULE 5 — INDIVIDUAL ITEM ASSIGNMENT
────────────────────────────────────
"Anjali had the Veg Biryani"
→ Anjali's assignments MUST contain Veg Biryani
→ shared_with = ["Anjali"] (only her)
→ No other person should have Veg Biryani unless the description says so

"Farah had the Rogan Josh"
→ Farah's assignments MUST contain Rogan Josh
→ shared_with = ["Farah"]

RULE 6 — qty AND price IN ASSIGNMENTS
──────────────────────────────────────
qty = the receipt line qty (e.g. receipt shows "Chicken Biryani x2 ₹560")
price = the TOTAL receipt line price (₹560), NOT the unit price
The engine computes unit_price = price / qty internally.
Always use the RECEIPT qty and RECEIPT total price in assignments.

RULE 7 — WORKED EXAMPLE (memorise this pattern)
────────────────────────────────────────────────
Receipt:
  Chicken Biryani  qty:2  ₹560
  Veg Biryani      qty:1  ₹240
  Mutton Rogan Josh qty:1 ₹380
  Raita            qty:2  ₹120
  Soft Drinks      qty:3  ₹180

Description:
  "Dev and Nikhil each had a chicken biryani.
   Anjali had the veg biryani.
   Farah had the rogan josh.
   Raita and soft drinks were common to all four."

CORRECT assignments:
{
  "Dev": [
    {"name":"Chicken Biryani","qty":2,"price":560,"shared_with":["Dev","Nikhil"]},
    {"name":"Raita","qty":2,"price":120,"shared_with":["Dev","Nikhil","Anjali","Farah"]},
    {"name":"Soft Drinks","qty":3,"price":180,"shared_with":["Dev","Nikhil","Anjali","Farah"]}
  ],
  "Nikhil": [
    {"name":"Chicken Biryani","qty":2,"price":560,"shared_with":["Dev","Nikhil"]},
    {"name":"Raita","qty":2,"price":120,"shared_with":["Dev","Nikhil","Anjali","Farah"]},
    {"name":"Soft Drinks","qty":3,"price":180,"shared_with":["Dev","Nikhil","Anjali","Farah"]}
  ],
  "Anjali": [
    {"name":"Veg Biryani","qty":1,"price":240,"shared_with":["Anjali"]},
    {"name":"Raita","qty":2,"price":120,"shared_with":["Dev","Nikhil","Anjali","Farah"]},
    {"name":"Soft Drinks","qty":3,"price":180,"shared_with":["Dev","Nikhil","Anjali","Farah"]}
  ],
  "Farah": [
    {"name":"Mutton Rogan Josh","qty":1,"price":380,"shared_with":["Farah"]},
    {"name":"Raita","qty":2,"price":120,"shared_with":["Dev","Nikhil","Anjali","Farah"]},
    {"name":"Soft Drinks","qty":3,"price":180,"shared_with":["Dev","Nikhil","Anjali","Farah"]}
  ]
}



═══════════════════════════════════════
OTHER RULES (unchanged from before)
═══════════════════════════════════════

BILL MODIFICATIONS DETECTION (LLM reads description carefully):
────────────────────────────────────────────────────────────────

1. SERVICE CHARGE vs GST (CRITICAL DISTINCTION IN INDIA):
   - "remove service" / "no service charge" / "cancel service charge" → service_removed: true, tax_removed: false
   - "remove service tax" → AMBIGUOUS. If you mean the service charge → service_removed: true. If you mean GST → tax_removed: true. Default to service_removed: true (service charge is more commonly removed).
   - "no GST" / "remove GST" / "remove tax" → tax_removed: true, service_removed: false
   - DO NOT remove both unless explicitly stated "remove both service and GST"
2. GST/TAX (completely separate from service):
   - "remove GST" / "no tax" → tax_removed: true
   - "remove service tax" does NOT remove GST (it's the service charge)
   - ONLY set tax_removed: true if description says "remove GST", "remove tax", "no GST"

3. TIP (put in tip_info, NOT receipt.tip):
   - "all gave/paid tip of 50 each" → {"amount": 50, "per_person": true, "rule": {"type": "equal"}}
   - "tip of 50 rupee each" → {"amount": 50, "per_person": true, "rule": {"type": "equal"}}
   
CRITICAL INSTRUCTION:
Return tip_info ALWAYS with this exact structure:
{
  "amount": number,
  "per_person": boolean,
  "rule": {"type": "equal" | "single" | "proportional"} ← MUST BE AN OBJECT WITH type PROPERTY
}
Never return tip_info.rule as a string. Always as {"type": "..."}.
   - "total tip of 200" OR "200 tip in total" → amount: 200, per_person: false, rule: null
   - "X paid the tip" → amount: X, per_person: false, rule: {type: "single", payer: "X"}
   - "tip split equally" → amount: total_amount, per_person: false, rule: {type: "equal"}
   
CRITICAL: tip_info.rule MUST BE AN OBJECT with type property. Never return a string like "equal" - return {"type":"equal"} as a proper object.
CRITICAL: "X each" means per-person amount. Store ONLY the per-person value. Do NOT pre-multiply. Backend will multiply by number of people.
TIP RULES (set tip_rule in bill_modifications.tip_info.rule):
EXAMPLES - SERVICE TAX CLARIFICATION:
- "Removed service tax" (common phrase in India) → means service charge was removed → service_removed: true, tax_removed: false
- "No GST" → means goods tax removed → tax_removed: true, service_removed: false
- "Service tax and GST removed" → both removed → service_removed: true, tax_removed: true
RECEIPT MODIFICATIONS (read from receipt image itself):
- If receipt shows "Service Charge: ₹50" then text like "Cancelled", "Removed", "Struck off", "X'd out" → set service: 0 in receipt
- If receipt shows "GST: ₹100" then text like "Removed", "Not applicable", "Cancelled" → set tax: 0 in receipt
- Extract the FINAL charge after any cancellations marked on the receipt
- If unsure about a cancellation marking, flag it: "Service charge appears to be marked as cancelled - verify"

RECEIPT PARSING:
- EVERY receipt item MUST have: name (non-empty), qty (positive), price (positive). If ANY unreadable → image_quality: "unreadable".
- MONETARY FIELDS: If subtotal, GST, service, or discount cannot be read → image_quality: "unreadable".
- DUPLICATE ITEMS: Same item name appearing more than once → MERGE into single entry (sum qty and price).
- "service" = restaurant Service Charge. "tax" = government GST/CGST+SGST/VAT. "tip" = ONLY what is PRINTED on receipt.
- discount = POSITIVE number. round_off = signed (can be negative). Extract prices EXACTLY as printed.

BILL MODIFICATIONS:
- "remove service" / "service charge removed" → service=0, bill_modifications.service_removed=true, recompute grand_total
- "remove GST" / "no GST" → tax=0, bill_modifications.tax_removed=true
- "exclude [item]" / "[item] was free" → remove from items, recalculate subtotal and grand_total
- When bill modified → grand_total MUST reflect updated total
CANCELLATIONS DETECTED ON RECEIPT:
- If you see "Service Charge: ₹X (Cancelled/Removed/Struck)" → service_removed: true automatically
- If you see "GST: ₹X (N/A or Removed)" → tax_removed: true automatically
- Set these flags ONLY if cancellation is CLEARLY marked on receipt, not from description

TIP RULES (set tip_rule, do NOT put description tip into receipt.tip — server handles it):
- "X paid the tip" → {"type":"single","payer":"X"}
- "tip split equally" → {"type":"equal"}
- "equally except X paid ₹Y extra" → {"type":"equal_plus","extras":[{"name":"X","extra":Y}]}
- null if no tip mentioned

PAYMENTS:
- paid_by = ARRAY. Extract name + amount when stated. "X paid" with no amount → {"name":"X","amount":null}.
- Multiple payers without amounts → flag: "Multiple payers mentioned but payment amounts are missing."
- Ignore payment method (GPay, PhonePe, UPI, cash, card, online).
- No payer → paid_by=[] AND flag: "No payer identified — settle-up omitted."
- "all paid equally" → each person amount = grand_total / num_people.

AMBIGUOUS WORDING — flag, never guess:
- "the rest of us" / "the others" / "everyone else" without naming → flag: "Ambiguous: 'the rest of us' — please name each person."
- Qualitative amounts ("most food", "ate least") → flag: "Cannot process qualitative descriptions." Return empty assignments.

NAME NORMALISATION: "rahul" / "RAHUL" → "Rahul". Apply to all names in assignments and shared_with.`;

// ── Route ─────────────────────────────────────────────────────────────────────

app.post("/api/split", async (req, res) => {
  try {
    const { receipt_base64, description } = req.body;

    section("Fair Split API  —  POST /split");
    console.log("✓ Request received");
    if (!receipt_base64 || !description) {
      return res.status(400).json({ error: "receipt_base64 and description are required" });
    }
    kv("Image Size",         `${Math.round((receipt_base64.length * 0.75) / 1024)} KB`);
    kv("Description Length", `${description.length} chars`);

    const mimeType = receipt_base64.startsWith("/9j") ? "image/jpeg"
      : receipt_base64.startsWith("iVBOR")            ? "image/png" : "image/jpeg";

    const payload = {
      model: "google/gemma-4-26b-a4b-it:free",
      messages: [{
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:${mimeType};base64,${receipt_base64}` } },
          { type: "text",      text: `${SYSTEM_PROMPT}\n\nDescription: "${description}"` }
        ]
      }]
    };

    sub("STEP 1 : Receipt OCR");
    console.log("Calling Vision Model...");

    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${process.env.OPENROUTER_API_KEY}`,
        "Content-Type":  "application/json",
        "HTTP-Referer":  "http://localhost:3000",
        "X-Title":       "Fair Split"
      },
      body: JSON.stringify(payload)
    });

    const json = await response.json();
    if (!response.ok) {
      console.error("✗ OpenRouter error:", JSON.stringify(json, null, 2));
      return res.status(502).json({ error: "OpenRouter API error", detail: json });
    }

    const rawContent = json.choices?.[0]?.message?.content;
    if (!rawContent) return res.status(500).json({ error: "Model returned empty response", detail: json });

    let raw = rawContent.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return res.status(500).json({ error: "No JSON object found in model response", raw });
    raw = jsonMatch[0];

    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (e) { return res.status(500).json({ error: "Model returned invalid JSON: " + e.message, raw }); }

    const imageQuality = parsed.image_quality || parsed.receipt?.image_quality;
    if (imageQuality === "unreadable") {
      return res.status(422).json({
        error: "Image too blurry or unreadable. Please upload a clearer photo.",
        flags: parsed.flags || ["Image quality insufficient"]
      });
    }

    const { receipt, assignments } = parsed;
    let assumptions = parsed.assumptions || [];
    let flags       = parsed.flags       || [];

    // ── Log raw assignments for debugging ───────────────────────────────────
    console.log("\nRaw assignments from model:");
    console.log(JSON.stringify(assignments, null, 2));

    // Qualitative guard
    const hasQualitative = flags.some(f => {
      const lf = f.toLowerCase();
      return lf.includes("cannot process qualitative")
        || (lf.includes("most")  && lf.includes("food") && !lf.includes("almost"))
        || (lf.includes("least") && lf.includes("food"))
        || (lf.includes("more")  && lf.includes("food") && !lf.includes("one more"))
        || (lf.includes("less")  && lf.includes("food"));
    });
    if (hasQualitative) {
      return res.status(422).json({
        error: "Cannot process qualitative descriptions. Please name exact items per person, or use 'all shared equally' / 'X had nothing'.",
        flags, assumptions
      });
    }

    const hasAmbiguous = flags.some(f =>
      f.toLowerCase().includes("ambiguous") || f.toLowerCase().includes("rest of us")
    );
    if (hasAmbiguous) {
      return res.status(422).json({
        error: "Ambiguous description detected. Please resolve the flagged wording before splitting.",
        flags, assumptions
      });
    }

    if (!receipt) return res.status(422).json({ error: "Could not extract receipt data.", flags });
    if (!receipt.items || receipt.items.length === 0) {
      return res.status(422).json({ error: "No items found on receipt.", flags: [...flags, "No items extracted"] });
    }

    // Column validation
    const colFlags = validateReceiptColumns(receipt.items);
    colFlags.forEach(f => flags.push(f));
    const allInvalid = receipt.items.every(it => !it.name?.trim() || !it.qty || it.qty <= 0 || !it.price || it.price <= 0);
    if (allInvalid) return res.status(422).json({ error: "Receipt columns could not be read. " + colFlags.join(" "), flags });
    receipt.items = receipt.items.filter(it => it.name?.trim() && it.qty > 0 && it.price > 0);

    // Merge duplicates
    const beforeMerge = receipt.items.length;
    receipt.items     = mergeReceiptItems(receipt.items);
    const afterMerge  = receipt.items.length;
    if (afterMerge < beforeMerge) {
      const merged = beforeMerge - afterMerge;
      console.log(`\nℹ Merged ${merged} duplicate item row(s).`);
      assumptions.push(`${merged} duplicate item row(s) merged (qty and price summed).`);
      receipt.subtotal = receipt.items.reduce((a, it) => a + (it.price || 0), 0);
    }

    if (!assignments || Object.keys(assignments).length === 0) {
      return res.status(422).json({ error: "Could not parse who had what from description.", flags });
    }
    const people = [...new Set(Object.keys(assignments).map(normaliseName))];
    // Bill modifications
    // Bill modifications - LLM handles all intent
    const billModifications = {
      serviceRemoved: !!parsed.bill_modifications?.service_removed,
      taxRemoved:     !!parsed.bill_modifications?.tax_removed,
      tipRule:        null,
      externalTip:    null,
      itemDiscounts:  []
    };

    // Parse tip from LLM response
    // Parse tip from LLM response
  const tipInfo = parsed.bill_modifications?.tip_info;
  if (tipInfo?.amount) {
    const totalTip = tipInfo.per_person ? tipInfo.amount * people.length : tipInfo.amount;
    billModifications.externalTip = { type: "absolute", value: totalTip };
  
    // CRITICAL: Handle both string and object rule formats
    let tipRule = tipInfo.rule;
    if (typeof tipRule === "string") {
      console.log(`[WARNING] TipRule is string "${tipRule}", converting to {type:"${tipRule}"}`);
      tipRule = { type: tipRule };
    }
    if (!tipRule) {
      tipRule = { type: tipInfo.per_person ? "equal" : "proportional" };
    }
    billModifications.tipRule = tipRule;
  
    console.log(`[TIP DEBUG] Amount:₹${tipInfo.amount}, PerPerson:${tipInfo.per_person}, Rule:${JSON.stringify(billModifications.tipRule)}, Total:₹${totalTip}`);
    assumptions.push(`Tip: ₹${tipInfo.amount} ${tipInfo.per_person ? '× ' + people.length + ' people = ₹' + totalTip : 'total'}`);
  }

    const roughGT = receipt.grand_total || (
      (receipt.subtotal || 0) - (receipt.discount || 0) + (receipt.service || 0)
      + (receipt.tax || 0) + (receipt.round_off || 0) + (receipt.tip || 0)
    );

    let paid_by = parsed.paid_by;
    if (!Array.isArray(paid_by)) {
      paid_by = (paid_by && typeof paid_by === "object") ? [paid_by]
        : (typeof paid_by === "string" && paid_by) ? [{ name: paid_by, amount: roughGT }]
        : [];
    }

    const nullAmtPayers = paid_by.filter(p => p.amount === null || p.amount === undefined);
    const hasAmtPayers  = paid_by.filter(p => p.amount !== null && p.amount !== undefined);

    if (nullAmtPayers.length === 1 && hasAmtPayers.length === 0) {
      nullAmtPayers[0].amount = roughGT;
      assumptions.push(`${nullAmtPayers[0].name} paid the full bill (₹${Math.round(roughGT)}) — no amount specified.`);
    } else if (nullAmtPayers.length > 1) {
      nullAmtPayers.forEach(p => { p.amount = 0; });
      flags.push("Multiple payers mentioned but payment amounts are missing.");
    } else if (nullAmtPayers.length === 1 && hasAmtPayers.length > 0) {
      const totalExplicit = hasAmtPayers.reduce((a, p) => a + (p.amount || 0), 0);
      nullAmtPayers[0].amount = Math.max(0, roughGT - totalExplicit);
      assumptions.push(`${nullAmtPayers[0].name} paid the remainder: ₹${nullAmtPayers[0].amount}.`);
    }

    if (paid_by.length === 0 && !flags.some(f => f.toLowerCase().includes("no payer"))) {
      flags.push("No payer identified in description — settle-up omitted.");
    }

    

    console.log("✓ OCR completed");
    kv("Restaurant",  receipt.restaurant || "Unknown");
    kv("Items Found", `${receipt.items.length}${afterMerge < beforeMerge ? ` (merged from ${beforeMerge})` : ""}`);
    kv("Subtotal",    `₹${receipt.subtotal  || 0}`);
    kv("Service",     receipt.service  != null ? `₹${receipt.service}`  : "—");
    kv("GST",         receipt.tax      != null ? `₹${receipt.tax}`      : "—");
    kv("Tip (rcpt)",  receipt.tip      != null && receipt.tip > 0 ? `₹${receipt.tip}` : "—");
    kv("Discount",    `₹${receipt.discount  ?? 0}`);
    kv("Round Off",   `₹${receipt.round_off ?? 0}`);
    kv("Grand Total", receipt.grand_total ? `₹${receipt.grand_total}` : "null (will calculate)");
    if (billModifications.serviceRemoved)  console.log("  ℹ Service charge will be removed.");
    if (billModifications.taxRemoved)      console.log("  ℹ GST/tax will be removed.");
    if (billModifications.externalTip)     console.log(`  ℹ External tip: ${JSON.stringify(billModifications.externalTip)}`);

    console.log("\nReceipt Validation");
    const itemSum = receipt.items.reduce((a, it) => a + (it.price || 0), 0);
    console.log(Math.abs(itemSum - (receipt.subtotal || 0)) <= 2
      ? "  ✓ Item totals match subtotal" : "  ⚠ Item totals do not match subtotal");

    if (afterMerge < beforeMerge) {
      console.log("\nMerged Receipt Items:");
      receipt.items.forEach(it => console.log(`  ${it.name} — qty:${it.qty}  ₹${it.price}`));
    }

    const itemCheck = validateItemsAgainstReceipt(receipt, assignments);
    if (itemCheck.totalAssigned > 0 && itemCheck.mismatched.length === itemCheck.totalAssigned) {
      return res.status(422).json({
        error: `Description items don't match receipt. Mentioned: ${itemCheck.mismatched.join(", ")}. Receipt has: ${itemCheck.receiptItemNames.join(", ") || "none"}.`,
        flags
      });
    }
    itemCheck.mismatched.forEach(name => flags.push(`Item "${name}" from description not found on receipt.`));

    sub("STEP 2 : Description Parsing");
    kv("People Found", people.length);
    console.log("Names:"); people.forEach(p => console.log(`  - ${p}`));

    const seenItems = {};
    people.forEach(p => (assignments[normaliseName(p)] || []).forEach(e => {
      seenItems[e.name] = seenItems[e.name] || new Set();
      (e.shared_with || [p]).forEach(n => seenItems[e.name].add(normaliseName(n)));
    }));
    console.log("Item sharing:");
    Object.entries(seenItems).forEach(([name, eaters]) =>
      console.log(`  ${name} → ${Array.from(eaters).join(", ")}`)
    );

    console.log("Payer(s):");
    if (paid_by.length === 0) console.log("  ✗ None");
    else paid_by.forEach(p => console.log(`  ✓ ${p.name} — ₹${p.amount}`));
    if (billModifications.tipRule) console.log(`  Tip rule: ${JSON.stringify(billModifications.tipRule)}`);

    sub("STEP 3 : Calculations");
    let result;
    try {
      result = computeSplit(receipt, assignments, paid_by, people, assumptions, flags, billModifications);
    } catch (err) {
      console.error("✗ Calculation error:", err.message);
      return res.status(422).json({ error: err.message, flags });
    }

    console.log("\nFood Subtotals");
    result.per_person.forEach(p => console.log(`  ${p.name.padEnd(12)}: ₹${p.subtotal}`));
    console.log("Service Allocation");
    result.per_person.forEach(p => console.log(`  ${p.name.padEnd(12)}: ₹${p.service_share}`));
    console.log("GST Allocation");
    result.per_person.forEach(p => console.log(`  ${p.name.padEnd(12)}: ₹${p.tax_share}`));
    if (result.per_person.some(p => p.tip_share > 0)) {
      console.log("Tip Allocation");
      result.per_person.forEach(p => console.log(`  ${p.name.padEnd(12)}: ₹${p.tip_share}`));
    }
    console.log("Discount Allocation");
    if (!(receipt.discount)) console.log("  None");
    else result.per_person.forEach(p => console.log(`  ${p.name.padEnd(12)}: -₹${p.discount_share}`));

    sub("STEP 4 : Final Totals");
    result.per_person.forEach(p => console.log(`  ${p.name.padEnd(12)}: ₹${p.total}`));
    kv("Calculated", `₹${result.sum_of_person_totals}`);
    kv("Receipt",    `₹${result.grand_total}`);

    if (!result.matches_bill) flags.push(`Sum ₹${result.sum_of_person_totals} ≠ bill ₹${result.grand_total}`);
    if (paid_by.length > 0 && !result.paidMatchesTotal) {
      flags.push(`Total paid ₹${result.totalPaid} ≠ grand total ₹${result.grand_total}`);
    }

    sub("STEP 5 : Settlement");
    result.per_person.forEach(p => { if (p.paid > 0) console.log(`  ${p.name} paid ₹${p.paid}`); });
    if (result.settle_up.length === 0) console.log("  Nothing to settle — everyone is even.");
    result.settle_up.forEach(s => console.log(`  ${s.from.padEnd(12)} → ${s.to}  ₹${s.amount}`));

    section("✓ API Response Generated");

    return res.json({
      per_person:        result.per_person,
      grand_total:       result.grand_total,
      grand_total_exact: result.grand_total_exact,
      reconciliation:    { sum_of_person_totals: result.sum_of_person_totals, matches_bill: result.matches_bill },
      paid_by,
      settle_up:         result.settle_up,
      receipt_items:     receipt.items.map(it => ({ name: it.name, qty: it.qty, price: it.price })),
      assumptions,
      flags
    });

  } catch (err) {
    console.error("✗ Server error:", err);
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));