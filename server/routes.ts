import { registerOperationsAssistant } from "./operations-ai";
import { beginPasswordMfa, registerStaffMfa } from "./mfa";
import { registerSubscriptionOrderRepair } from "./subscription-order-repair";
import { startThursdaySubscriptionReminder, sendThursdayReminderTest, parseSubscriptionStaffRecipients } from "./subscription-staff-reminder";
import { sendTrackedSubscriptionInvite, type SubscriptionMailContext } from "./subscription-mail";
import { registerDispatch, setupDispatchTables } from "./dispatch";
import { registerShopReturns, setupShopReturnTables } from "./shop-returns";
import { operationalWeek, operationalWeekByKey, staffOrderDate, type OperationalWeek } from "@shared/week";
import { christmasMatcher, christmasOnly } from "./christmas";
import express from "express";
import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { fetchWooOrders, fetchWooProducts, fetchWooVariations, decodeHtmlEntities } from "./woocommerce";
import { insertProductSchema, insertIngredientSchema, insertOrderSchema, insertOrderItemSchema, insertManualQuantitySchema } from "@shared/schema";
import * as XLSX from "xlsx";
import PDFDocument from "pdfkit";
import multer from "multer";
import bcrypt from "bcrypt";
import nodemailer from "nodemailer";
import crypto from "crypto";
import { log } from "./index";
import { getUncachableStripeClient } from "./stripeClient";
import { pool } from "./db";
import { registerKitchenAuditRoutes } from "./kitchen-audit";
import { registerDebugExport } from "./debug-export";
import { registerOrderActions } from "./order-actions";
import { registerCustomerPortal, sendCustomerPortalNotification, customerEmailContent, createCustomerAlert } from "./customer-portal";
import { wooCredentials, saveWooCredentials, wooFetch } from "./woo-credentials";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

function parseSourceFilter(source: string | undefined): { website: boolean; tuesday: boolean; manual: boolean } | null {
  if (source === undefined || source === null) return null;
  if (source === "") return { website: false, tuesday: false, manual: false };
  const parts = source.split(",");
  return {
    website: parts.includes("website"),
    tuesday: parts.includes("tuesday"),
    manual: parts.includes("manual"),
  };
}

function matchesSource(item: { isManual: boolean; isTuesday: boolean }, filter: { website: boolean; tuesday: boolean; manual: boolean }): boolean {
  if (item.isTuesday) return filter.tuesday;
  if (item.isManual) return filter.manual;
  return filter.website;
}

let syncInterval: ReturnType<typeof setInterval> | null = null;
let syncInProgress = false;
let startupTimeout: ReturnType<typeof setTimeout> | null = null;
let lastOrderSyncStartedAt: string | null = null;
let lastOrderSyncCompletedAt: string | null = null;
let lastOrderSyncError: string | null = null;
let lastOrderSyncSummary: { imported: number; updated: number; total: number } | null = null;

const DELIVERY_DEPOT = {
  lat: 55.8156,
  lng: -4.2211,
};

const DELIVERY_SERVICE_RADIUS_KM = 180;

function extractUkPostcode(raw: string): string | null {
  const match = raw.match(/\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/i);
  if (!match) return null;
  return match[1].toUpperCase().replace(/\s+/g, " ").trim();
}

function normalizePostcode(value: string | null | undefined): string {
  return (value || "").toUpperCase().replace(/\s+/g, "");
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (n: number) => n * Math.PI / 180;
  const earthRadiusKm = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return earthRadiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isPlausibleDeliveryCoordinate(lat: number | null, lng: number | null): boolean {
  if (lat === null || lng === null || !Number.isFinite(lat) || !Number.isFinite(lng)) return false;

  // Hard UK sanity check, then keep results within a generous delivery radius
  // around the Glasgow depot. This rejects same-named US/overseas locations.
  if (lat < 49 || lat > 61 || lng < -9 || lng > 3) return false;

  return haversineKm(DELIVERY_DEPOT.lat, DELIVERY_DEPOT.lng, lat, lng) <= DELIVERY_SERVICE_RADIUS_KM;
}

function buildAddressVariants(raw: string): string[] {
  const postcode = extractUkPostcode(raw);
  const cleaned = raw
    .replace(/,?\s*(GB|UK|United Kingdom)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();

  const variants: string[] = [];
  const add = (value: string) => {
    const trimmed = value.trim().replace(/^,|,$/g, "").trim();
    if (trimmed && !variants.includes(trimmed)) variants.push(trimmed);
  };

  // Explicit country bias is important: local street/town names are otherwise
  // occasionally resolved to similarly named places in the USA.
  add(`${cleaned}, Scotland, United Kingdom`);
  add(cleaned);

  // Flats and unit identifiers can confuse Nominatim. Keep a street-level fallback.
  const noFlat = cleaned.replace(/^(Flat|Unit|Apartment|Apt|Suite)\s+[^,]+,?\s*/i, "").trim();
  if (noFlat !== cleaned) {
    add(`${noFlat}, Scotland, United Kingdom`);
    add(noFlat);
  }

  const noSubunit = cleaned.replace(/^\d+\/\d+\s+/i, "").trim();
  if (noSubunit !== cleaned) {
    add(`${noSubunit}, Scotland, United Kingdom`);
    add(noSubunit);
  }

  if (postcode) {
    add(`${postcode}, Scotland, United Kingdom`);
    add(postcode);
  }

  return variants;
}

type GeocodeResult = {
  lat: number | null;
  lng: number | null;
  displayName: string | null;
  postcode: string | null;
  source: "nominatim" | "postcodes.io" | null;
};

async function geocodeUkAddress(rawAddress: string): Promise<GeocodeResult> {
  const postcode = extractUkPostcode(rawAddress);
  const variants = buildAddressVariants(rawAddress);

  for (const variant of variants) {
    try {
      const params = new URLSearchParams({
        format: "jsonv2",
        q: variant,
        limit: "5",
        countrycodes: "gb",
        addressdetails: "1",
        dedupe: "1",
        // Bias towards west/central Scotland while countrycodes=gb is the hard limit.
        viewbox: "-6.2,56.7,-2.3,54.3",
      });

      const response = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
        headers: {
          "User-Agent": "SimpleKitchenPrepDeliveryRoutes/1.0 (admin.simplekitchenprep.com)",
          "Accept-Language": "en-GB,en;q=0.9",
        },
      });

      const contentType = response.headers.get("content-type") || "";
      if (!response.ok || !contentType.includes("application/json")) {
        await new Promise(r => setTimeout(r, 1100));
        continue;
      }

      const data = await response.json() as any[];
      const candidates = (Array.isArray(data) ? data : [])
        .map(item => {
          const lat = Number.parseFloat(item.lat);
          const lng = Number.parseFloat(item.lon);
          const countryCode = String(item.address?.country_code || "").toLowerCase();
          const resultPostcode = String(item.address?.postcode || "");
          const postcodeMatch = Boolean(
            postcode && normalizePostcode(resultPostcode) === normalizePostcode(postcode)
          );
          const distanceKm = Number.isFinite(lat) && Number.isFinite(lng)
            ? haversineKm(DELIVERY_DEPOT.lat, DELIVERY_DEPOT.lng, lat, lng)
            : Number.POSITIVE_INFINITY;

          let score = Number(item.importance || 0);
          if (countryCode === "gb") score += 10;
          if (postcodeMatch) score += 100;
          if (/scotland/i.test(String(item.display_name || ""))) score += 5;
          score -= distanceKm / 1000;

          return { item, lat, lng, countryCode, score };
        })
        .filter(candidate =>
          candidate.countryCode === "gb" &&
          isPlausibleDeliveryCoordinate(candidate.lat, candidate.lng)
        )
        .sort((a, b) => b.score - a.score);

      const best = candidates[0];
      if (best) {
        return {
          lat: best.lat,
          lng: best.lng,
          displayName: String(best.item.display_name || variant),
          postcode: String(best.item.address?.postcode || postcode || "") || null,
          source: "nominatim",
        };
      }
    } catch {
      // Continue to the next address variant.
    }

    await new Promise(r => setTimeout(r, 1100));
  }

  // If street-level lookup fails but we have a UK postcode, postcodes.io gives a
  // reliable UK-only centroid. It is much safer than accepting an overseas match.
  if (postcode) {
    try {
      const response = await fetch(`https://api.postcodes.io/postcodes/${encodeURIComponent(postcode)}`);
      if (response.ok) {
        const payload = await response.json() as any;
        const lat = Number(payload?.result?.latitude);
        const lng = Number(payload?.result?.longitude);
        if (isPlausibleDeliveryCoordinate(lat, lng)) {
          return {
            lat,
            lng,
            displayName: payload?.result?.admin_ward
              ? `${postcode} — ${payload.result.admin_ward}`
              : postcode,
            postcode,
            source: "postcodes.io",
          };
        }
      }
    } catch {
      // Leave unresolved rather than guessing.
    }
  }

  return { lat: null, lng: null, displayName: null, postcode, source: null };
}

// Calendar arithmetic, never DST-sensitive elapsed-week milliseconds.
function londonCalendarParts(date: Date): { y: number; m: number; d: number; weekday: number; hour: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "short", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const part = (type: string) => parts.find(p => p.type === type)?.value || "";
  const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    y: Number(part("year")), m: Number(part("month")), d: Number(part("day")),
    weekday: weekdays[part("weekday")] ?? date.getUTCDay(),
    hour: Number(part("hour")),
  };
}

function londonSaturday(date: Date, live = false): Date {
  const p = londonCalendarParts(date);
  const Saturday = new Date(Date.UTC(p.y, p.m - 1, p.d));
  const back = p.weekday === 6 ? (live && p.hour < 12 ? 7 : 0)
    : p.weekday === 0 ? 1 : p.weekday + 1;
  Saturday.setUTCDate(Saturday.getUTCDate() - back);
  return Saturday;
}

// Week 1 reference and invite timestamps are anchored by their London
// calendar Saturday, regardless of BST, server TZ or PostgreSQL storage hour.
async function getCurrentWeekInfo(asOf?: Date): Promise<{ weekNumber: number; categoryName: string }> {
  const refStr = await storage.getSetting("week1ReferenceDate");
  if (!refStr) return { weekNumber: 1, categoryName: "Week 1" };
  const ref = new Date(refStr);
  if (Number.isNaN(ref.getTime())) return { weekNumber: 1, categoryName: "Week 1" };
  const first = londonSaturday(ref);
  const target = londonSaturday(asOf ?? new Date(), asOf == null);
  const days = Math.round((target.getTime() - first.getTime()) / 86400000);
  const weekNumber = days < 0 ? 1 : (Math.floor(days / 7) % 6) + 1;
  return { weekNumber, categoryName: `Week ${weekNumber}` };
}

// An existing email URL always uses the target invite's week. The midpoint
// corrects legacy Friday-23:00 / Saturday-00:00 / 14:00 anchors.
async function getInviteWeekInfo(invite: { weekFrom: Date | string; weekTo?: Date | string | null }) {
  const from = new Date(invite.weekFrom);
  const to = invite.weekTo ? new Date(invite.weekTo) : null;
  if (!Number.isNaN(from.getTime()) && to && !Number.isNaN(to.getTime()) && to > from) {
    return getCurrentWeekInfo(new Date(from.getTime() + (to.getTime() - from.getTime()) / 2));
  }
  return getCurrentWeekInfo(from);
}

// The invite's stored timestamp may be Friday 23:00 UTC under BST or
// Saturday midnight/afternoon. Operational orders must use a consistent
// Saturday afternoon anchor inside all Sat–Thu Orders, labels and prep windows.
function getSubscriptionOperationalOrderDate(invite: { weekFrom: Date | string; weekTo?: Date | string | null }): Date {
  const from = new Date(invite.weekFrom);
  const to = invite.weekTo ? new Date(invite.weekTo) : null;
  const reference = to && to.getTime() > from.getTime()
    ? new Date((from.getTime() + to.getTime()) / 2)
    : from;
  return new Date(londonSaturday(reference).getTime() + 14 * 60 * 60 * 1000);
}

function applyAddDeliveryUpgrades(ordersWithItems: Array<{ customerEmail: string | null; customerName: string; fulfillmentType: string | null; items: Array<{ productName: string }> }>): void {
  const deliveryEmails = new Set<string>();
  const deliveryNames = new Set<string>();
  for (const o of ordersWithItems) {
    const hasAddDelivery = o.items.some(i => i.productName.toLowerCase().includes("add delivery"));
    if (hasAddDelivery) {
      if (o.customerEmail) deliveryEmails.add(o.customerEmail.toLowerCase());
      deliveryNames.add(o.customerName.toLowerCase());
    }
  }
  for (const o of ordersWithItems) {
    if (o.fulfillmentType === "delivery") continue;
    const emailMatch = o.customerEmail && deliveryEmails.has(o.customerEmail.toLowerCase());
    const nameMatch = deliveryNames.has(o.customerName.toLowerCase());
    if (emailMatch || nameMatch) {
      o.fulfillmentType = "delivery";
    }
  }
}

async function persistDeliveryUpgrades(): Promise<number> {
  const from = new Date();
  from.setDate(from.getDate() - 28);
  const ordersList = await storage.getOrders(from, new Date());
  const ordersWithItems = await Promise.all(
    ordersList.map(async (o) => ({ ...o, items: await storage.getOrderItems(o.id) }))
  );
  const originalTypes = new Map(ordersWithItems.map(o => [o.id, o.fulfillmentType]));
  applyAddDeliveryUpgrades(ordersWithItems);
  let upgraded = 0;
  for (const o of ordersWithItems) {
    if (o.fulfillmentType !== originalTypes.get(o.id)) {
      await storage.updateOrder(o.id, { fulfillmentType: o.fulfillmentType ?? "delivery" });
      log(`Delivery upgrade: order ${o.id} (${o.customerName}) → delivery`, "sync");
      upgraded++;
    }
  }
  return upgraded;
}

function detectFulfillmentType(wooOrder: any): string {
  const shippingLines = Array.isArray(wooOrder.shipping_lines) ? wooOrder.shipping_lines : [];
  // WooCommerce and Christmas delivery plugins often use names like
  // "Christmas Eve Delivery", not the literal prefix "Delivery".
  // Explicit collection method must win over a shipping address or delivery note.
  for (const line of shippingLines) {
    const title = String(line.method_title || "").toLowerCase();
    const id = String(line.method_id || "").toLowerCase();
    if (/local[_-]?pickup|collection|collect|pick\s*up/.test(id+" "+title)) return "collection";
  }
  for (const line of shippingLines) {
    const title = String(line.method_title || "").toLowerCase();
    const id = String(line.method_id || "").toLowerCase();
    if (/delivery|shipping|flat[_-]?rate|free[_-]?shipping|courier|postcode/.test(id+" "+title)) return "delivery";
  }
  // Checkout-specific method saved in Woo order metadata.
  const metadata = Array.isArray(wooOrder.meta_data) ? wooOrder.meta_data : [];
  const methodKeys = /delivery.?method|shipping.?method|fulfilment.?method|fulfillment.?method|delivery.?collection|collection.?delivery|order.?type/i;
  for (const m of metadata) {
    if (!methodKeys.test(String(m.key||""))) continue;
    const val=String(m.value||"").toLowerCase();
    if (/collection|collect|pickup|pick\s*up/.test(val)) return "collection";
    if (/delivery|shipping|courier/.test(val)) return "delivery";
  }
  return "collection";
}

const DEFAULT_EMAIL_SUBJECT = "Choose Your Meals This Week - Simple Kitchen Prep";
const DEFAULT_EMAIL_BODY = `<h2 style="color: #333;">Hi {{firstName}},</h2>
<p>It's time to choose your <strong>{{qty}} meals</strong> for this week!</p>
<p>Click the button below to select your preferences:</p>
<div style="text-align: center; margin: 30px 0;">
  <a href="{{url}}" style="background-color: #16a34a; color: white; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-size: 16px; font-weight: bold;">Choose My Meals</a>
</div>
<p style="color: #666; font-size: 14px;">If the button doesn't work, copy and paste this link into your browser:</p>
<p style="color: #666; font-size: 12px; word-break: break-all;">{{url}}</p>
<hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
<p style="color: #999; font-size: 12px;">Simple Kitchen Prep</p>`;

const DEFAULT_SETTINGS: Record<string, string> = {
  sync_interval_minutes: "60",
  sync_enabled: "true",
  order_window_open_day: "6",
  order_window_open_hour: "12",
  order_window_close_day: "3",
  order_window_close_hour: "24",
  week1ReferenceDate: "",
  subscription_email_subject: DEFAULT_EMAIL_SUBJECT,
  subscription_email_body: DEFAULT_EMAIL_BODY,
  subscription_staff_reminder_enabled: "true",
  subscription_staff_reminder_recipients: "simplekitchenprep@gmail.com",
  portal_url: "https://admin.simplekitchenprep.com",
  smtp_host: "",
  smtp_port: "587",
  smtp_user: "",
  smtp_pass: "",
  smtp_from: "",
  stripe_mode: "test",
  stripe_test_secret_key: "",
  stripe_test_publishable_key: "",
  stripe_live_secret_key: "",
  stripe_live_publishable_key: "",
  packaging_cost: "0",
};

const ALLOWED_SETTINGS_KEYS = new Set(Object.keys(DEFAULT_SETTINGS));
const MIN_SYNC_INTERVAL = 5;
const MAX_SYNC_INTERVAL = 1440;

// Module-level SMTP transporter (available to auto-sync)
const smtpTransporter = process.env.SMTP_HOST ? nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: parseInt(process.env.SMTP_PORT || "587"),
  secure: parseInt(process.env.SMTP_PORT || "587") === 465,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
}) : null;

// Base URL captured from first incoming HTTP request (used by auto-send emails)
let capturedBaseUrl = "";

// Module-level week range helper (used by both sync and send endpoint).
// Window: Saturday 00:00 → Thursday 07:00 UK time (5 days later).
// This matches the client-side getOrderWindow so the meal count is always consistent
// between the orders table, weekly stats, and smart-stamp product lookups.
// Previously ended Wednesday 23:59, which created a Thu–Fri gap where orders
// were invisible to smart-stamp-all, causing it to fall back to stale templates
// and stamp products from the wrong week's menu.
// Shared Saturday-to-Thursday operational range. The Saturday noon turnover
// is based on Europe/London and the resulting boundary is stored in UTC.
function getWeekRange(offset = 0): { from: Date; to: Date } {
  const from = londonSaturday(new Date(), true);
  from.setUTCDate(from.getUTCDate() + offset * 7);
  const to = new Date(from);
  to.setUTCDate(to.getUTCDate() + 5);
  to.setUTCHours(7, 0, 0, 0);
  return { from, to };
}

// Mid-afternoon Saturday is safe for timestamp-without-time-zone columns
// even when the connected server/database interprets BST differently.
function getSubscriptionWeekFrom(week: Date): Date {
  return new Date(week.getTime() + 14 * 60 * 60 * 1000);
}

// Staff stamp/amend/remove actions work on the week shown on screen, sent as
// its Saturday key. Older clients that send nothing get the current week.
// Returns null for a malformed key so the route can answer 400.
function staffWeek(req: { body?: any; query?: any }): OperationalWeek | null {
  const key = req.body?.weekStart ?? req.query?.weekStart;
  if (key === undefined || key === null || key === "") return operationalWeek(0);
  return operationalWeekByKey(key);
}

// Auto-send window: Saturday through Wednesday 20:00 UK time
function isWithinAutoSendWindow(): boolean {
  const now = new Date();
  const ukNow = new Date(now.toLocaleString("en-US", { timeZone: "Europe/London" }));
  const day = ukNow.getDay(); // 0=Sun … 6=Sat
  if (day === 6 || day === 0 || day === 1 || day === 2) return true; // Sat–Tue always ok
  if (day === 3) return ukNow.getHours() < 20; // Wed before 8 pm ok
  return false; // Thu/Fri — closed, admin does it manually
}

// Extract subscription slots from an order.
// Returns one entry per subscription item found, with the correct isTuesday flag.
// For orders that contain both "Saturday Delivery" and "Tuesday Delivery" (dual-day orders),
// one slot gets isTuesday=false (Saturday) and one gets isTuesday=true (Tuesday).
// For "2 week" subscription products, one dual-day slot is returned (isDual=true).
const SUB_PATTERN = /meal\s+subscription(?:\s+\d+\s*week)?\s*-\s*(\d+)/i;
const TWO_WEEK_PATTERN = /2\s*week/i;
const WEEKLY_SUB_PATTERN = /weekly.*meal.*subscription|meal.*subscription.*weekly/i;
const SUBSCRIPTION_NAME_PATTERN = /meal\s+subscription|\d+\s*meals?\s+subscription|weekly.*meal.*subscription|meal.*subscription.*weekly/i;

function isSubscriptionProductName(name: string): boolean {
  return SUBSCRIPTION_NAME_PATTERN.test(name || "");
}

function getSubscriptionQuantity(item: { productName: string; quantity?: number }): number {
  const name = item.productName;
  const match = name.match(/[-–—:]\s*(\d+)\b/) ||
    name.match(/\b(\d+)\s*meals?\s+subscription\b/i) ||
    name.match(/\b(\d+)\s*meals?\b/i) ||
    name.match(/\bmeal\s+subscription\s+(\d+)(?!\s*weeks?\b)/i);
  const count = match ? Number(match[1]) : Number(item.quantity || 0);
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

function getSubscriptionSlots(order: { isTuesday: boolean; items: Array<{ productName: string; quantity?: number }> }): Array<{ qty: number; isTuesday: boolean; isDual: boolean }> {
  const subItems = order.items.filter(i => isSubscriptionProductName(i.productName));
  if (subItems.length === 0) return [];

  const hasSatDelivery = order.items.some(i => /saturday.*delivery|delivery.*saturday/i.test(i.productName));
  const hasTueDelivery = order.items.some(i => /tuesday.*delivery|delivery.*tuesday/i.test(i.productName));

  if (subItems.length > 1 && hasSatDelivery && hasTueDelivery) {
    return subItems.map((item, idx) => ({
      qty: getSubscriptionQuantity(item),
      isTuesday: idx % 2 !== 0,
      isDual: false,
    })).filter(s => s.qty > 0);
  }

  return subItems.map(item => {
    const qty = getSubscriptionQuantity(item);
    const isDual = TWO_WEEK_PATTERN.test(item.productName);
    return { qty, isTuesday: isDual ? false : order.isTuesday, isDual };
  }).filter(s => s.qty > 0);
}

// Old pending URLs use a current-week invite if one exists for exactly the
// same customer and delivery day. Never create a new invite from an expired URL.
async function resolveInviteForSelection(token: string) {
  const old = await storage.getSubscriptionInviteByToken(token);
  if (!old || old.status !== "pending") return old;
  const current = getWeekRange(0);
  if (new Date(old.weekTo).getTime() >= current.from.getTime() - 18 * 3600000) return old;
  const newer = await storage.getSubscriptionInvites(current.from, current.to);
  return newer.find(i =>
    i.customerEmail.trim().toLowerCase() === old.customerEmail.trim().toLowerCase() &&
    i.isTuesday === old.isTuesday && i.isDual === old.isDual &&
    (i.status === "pending" || i.status === "completed")
  ) || old;
}

// All invitation send paths share a single SMTP configuration and renderer.
async function getSubscriptionMailContext(): Promise<SubscriptionMailContext | null> {
  const transporter = await getSmtpTransporter();
  const fromEmail = await getSmtpFromEmail();
  if (!transporter || !fromEmail) return null;
  const settings = await getSettingsMap();
  return {
    transporter, fromEmail, baseUrl: await getPortalBaseUrl(),
    subject: settings.subscription_email_subject || DEFAULT_EMAIL_SUBJECT,
    body: settings.subscription_email_body || DEFAULT_EMAIL_BODY,
  };
}

// Attempt to auto-send subscription invite emails for any subscription order
// in the current week that hasn't already been invited.
async function autoSendSubscriptionInvites(): Promise<void> {
  if (process.env.NODE_ENV !== "production" || !isWithinAutoSendWindow()) return;
  try {
    const mail = await getSubscriptionMailContext();
    if (!mail) return;
    const week = getWeekRange(0);
    const existing = await storage.getSubscriptionInvites(week.from, week.to);
    for (const invite of existing.filter(i =>
      i.orderId != null && i.status === "pending" &&
      !i.inviteEmailLegacy && !i.inviteEmailSentAt)) {
      await sendTrackedSubscriptionInvite(invite, mail, {
        dayLabel: invite.isDual ? " (Sat + Tue)" : (invite.isTuesday ? " (Tuesday)" : " (Saturday)"),
      });
    }
    const orders = await storage.getOrders(week.from, week.to);
    const withItems = await Promise.all(orders.map(async o => ({
      ...o, items: await storage.getOrderItems(o.id),
    })));
    const keys = new Set(existing.filter(i => i.orderId != null)
      .map(i => i.orderId + "-" + (i.isDual ? "dual" : String(i.isTuesday))));
    for (const order of withItems.filter(o => o.items.some(i => isSubscriptionProductName(i.productName)))) {
      for (const slot of getSubscriptionSlots(order)) {
        const key = order.id + "-" + (slot.isDual ? "dual" : String(slot.isTuesday));
        if (keys.has(key)) continue;
        const oldAddress = await storage.getCustomerDeliveryAddress(order.customerEmail || "", order.customerName);
        const invite = await storage.createSubscriptionInvite({
          orderId: order.id, customerEmail: order.customerEmail || "",
          customerName: order.customerName, token: crypto.randomBytes(32).toString("hex"),
          subscriptionQuantity: slot.qty, status: "pending",
          weekFrom: getSubscriptionWeekFrom(week.from), weekTo: week.to,
          deliveryAddress: order.deliveryAddress || oldAddress?.deliveryAddress || null,
          fulfillmentType: order.fulfillmentType || oldAddress?.fulfillmentType || "delivery",
          isTuesday: slot.isTuesday, isDual: slot.isDual,
        } as any);
        keys.add(key);
        await sendTrackedSubscriptionInvite(invite, mail, {
          dayLabel: slot.isDual ? " (Sat + Tue)" : (slot.isTuesday ? " (Tuesday)" : " (Saturday)"),
        });
      }
    }
  } catch (error: any) {
    log("autoSendSubscriptionInvites error: " + String(error?.message || error), "sync");
  }
}

let subscriberSyncInProgress = false;

async function runSubscriberSync(): Promise<void> {
  if (subscriberSyncInProgress) {
    log("Subscriber sync: skipping, previous run still in progress", "sync");
    return;
  }
  if (process.env.NODE_ENV !== "production") return;
  if (!isWithinAutoSendWindow()) return;

  subscriberSyncInProgress = true;
  try {
    const activeSubscribers = await storage.getSubscribers(true);
    if (activeSubscribers.length === 0) return;

    const week = getWeekRange(0);
    const existingInvites = await storage.getSubscriptionInvites(week.from, week.to);
    const invitedSubscriberIds = new Set(
      existingInvites
        .filter(i => (i as any).subscriberId != null)
        .map(i => (i as any).subscriberId as number)
    );

    const mail = await getSubscriptionMailContext();

    // Existing genuinely new pending invitations must be retried after an
    // SMTP failure. Legacy pre-tracking rows are deliberately never auto-sent.
    if (mail) {
      for (const invite of existingInvites.filter(i =>
        i.subscriberId != null && i.status === "pending" &&
        !i.inviteEmailLegacy && !i.inviteEmailSentAt)) {
        await sendTrackedSubscriptionInvite(invite, mail, {
          dayLabel: invite.isDual ? " (Sat + Tue)" : (invite.isTuesday ? " (Tuesday)" : " (Saturday)"),
        });
      }
    }

    // ── Auto-invite: create invite for each subscriber missing one this week ──
    for (const sub of activeSubscribers) {
      if (invitedSubscriberIds.has(sub.id)) continue;
      const isTuesdaySub = sub.deliveryDay === "tue";
      const isDualSub = sub.deliveryDay === "dual";
      const oldAddress = await storage.getCustomerDeliveryAddress(sub.customerEmail, sub.customerName);
      let invite: any;
      try {
        invite = await storage.createSubscriptionInvite({
          orderId: null, customerEmail: sub.customerEmail,
          customerName: sub.customerName, token: crypto.randomBytes(32).toString("hex"),
          subscriptionQuantity: sub.quantity, status: "pending",
          weekFrom: getSubscriptionWeekFrom(week.from), weekTo: week.to,
          deliveryAddress: oldAddress?.deliveryAddress || null,
          fulfillmentType: oldAddress?.fulfillmentType || "delivery",
          isTuesday: isTuesdaySub, isDual: isDualSub, subscriberId: sub.id,
          includedOats: sub.includedOats || 0,
          includedSweetTreats: sub.includedSweetTreats || 0,
        } as any);
      } catch (error: any) {
        if (error?.code === "23505") { invitedSubscriberIds.add(sub.id); continue; }
        throw error;
      }
      invitedSubscriberIds.add(sub.id);
      if (mail) await sendTrackedSubscriptionInvite(invite, mail, {
        dayLabel: isDualSub ? " (Sat + Tue)" : (isTuesdaySub ? " (Tuesday)" : " (Saturday)"),
      });
    }

    // Keep payment-link generation and payment reminders unchanged.
    // They use the same SMTP/base URL configuration, but are not invite emails.
    const transporter = mail?.transporter;
    const fromEmail = mail?.fromEmail;
    const baseUrl = mail?.baseUrl || await getPortalBaseUrl();

    // ── Auto-payment: send Stripe link if due and not recently sent ────────
    // nextPaymentDueAt is only advanced by the Stripe webhook (checkout.session.completed).
    // We track lastPaymentSentAt to avoid re-sending too frequently while a session is open.
    const PAYMENT_RETRY_DAYS = 7; // min days between resend attempts for an unpaid link
    const now = new Date();
    const retryThreshold = new Date(now);
    retryThreshold.setDate(retryThreshold.getDate() - PAYMENT_RETRY_DAYS);

    for (const sub of activeSubscribers) {
      const isDue = sub.nextPaymentDueAt ? new Date(sub.nextPaymentDueAt) <= now : true;
      if (!isDue) continue;

      // Avoid re-sending if a link was sent recently (payment may still be open)
      const recentlySent = sub.lastPaymentSentAt && new Date(sub.lastPaymentSentAt) > retryThreshold;
      if (recentlySent) continue;

      const stripeKey = await getActiveStripeSecretKey();
      if (!stripeKey) continue;

      const stripe = await getUncachableStripeClient(stripeKey);
      const mealsPence = sub.quantity * 775 * sub.paymentIntervalWeeks;
      const deliveryFeePence = sub.deliveryFeePence ?? 0;
      const amountPence = mealsPence + deliveryFeePence;
      const weeksLabel = sub.paymentIntervalWeeks === 1 ? "1 week" : `${sub.paymentIntervalWeeks} weeks`;

      try {
        // Idempotency key scoped to subscriber + current ISO week — ensures the same
        // Stripe session is returned if this subscriber's sync runs concurrently or retries.
        const weekKey = week.from.toISOString().slice(0, 10);
        const idempotencyKey = `sub-payment-${sub.id}-${weekKey}`;

        const lineItems: any[] = [{
          price_data: {
            currency: "gbp",
            unit_amount: 775 * sub.paymentIntervalWeeks,
            product_data: { name: `Meal subscription – ${sub.quantity} meals × ${weeksLabel}` },
          },
          quantity: sub.quantity,
        }];
        if (deliveryFeePence > 0) {
          lineItems.push({
            price_data: {
              currency: "gbp",
              unit_amount: deliveryFeePence,
              product_data: { name: "Delivery" },
            },
            quantity: 1,
          });
        }

        const session = await stripe.checkout.sessions.create({
          payment_method_types: ["card"],
          line_items: lineItems,
          mode: "payment",
          customer_email: sub.customerEmail,
          success_url: `${baseUrl}/`,
          cancel_url: `${baseUrl}/`,
          metadata: { subscriberId: String(sub.id), customerName: sub.customerName },
        }, { idempotencyKey });

        // Record that a link was sent. nextPaymentDueAt is NOT advanced here —
        // it is only updated by the Stripe webhook on confirmed payment.
        await storage.updateSubscriber(sub.id, { lastPaymentSentAt: now });

        if (transporter && fromEmail) {
          const firstName = sub.customerName.split(" ")[0];
          const amountGbp = `£${(amountPence / 100).toFixed(2)}`;
          await transporter.sendMail({
            from: fromEmail,
            to: sub.customerEmail,
            subject: `Your subscription payment – ${amountGbp} for ${weeksLabel}`,
            html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;">
              <h2 style="color:#059669;">Hi ${firstName},</h2>
              <p>Your subscription payment of <strong>${amountGbp}</strong> is now due (${sub.quantity} meals × ${weeksLabel}).</p>
              <a href="${session.url}" style="display:inline-block;background:#059669;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold;margin:12px 0;">Pay ${amountGbp}</a>
              <p style="color:#6b7280;font-size:13px;margin-top:24px;">If you have any questions, please reply to this email.</p>
            </div>`,
          });
        }
        log(`Subscriber payment link sent to ${sub.customerName} (${sub.customerEmail}) for £${(amountPence / 100).toFixed(2)}`, "sync");
      } catch (err: any) {
        log(`Subscriber payment link failed for ${sub.customerName}: ${err.message}`, "sync");
      }
    }
  } catch (err: any) {
    log(`runSubscriberSync error: ${err.message}`, "sync");
  } finally {
    subscriberSyncInProgress = false;
  }
}

async function getSettingsMap(): Promise<Record<string, string>> {
  const allSettings = await storage.getAllSettings();
  const map: Record<string, string> = { ...DEFAULT_SETTINGS };
  for (const s of allSettings) {
    map[s.key] = s.value;
  }
  return map;
}

// Build a nodemailer transporter preferring DB-stored SMTP settings over env vars
async function getSmtpTransporter(): Promise<nodemailer.Transporter | null> {
  const s = await getSettingsMap();
  const host = s.smtp_host || process.env.SMTP_HOST;
  const port = parseInt(s.smtp_port || process.env.SMTP_PORT || "587");
  const user = s.smtp_user || process.env.SMTP_USER;
  const pass = s.smtp_pass || process.env.SMTP_PASS;
  if (!host || !user || !pass) return null;
  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });
}

// Return the portal base URL, preferring the DB-stored setting
async function getPortalBaseUrl(): Promise<string> {
  const s = await getSettingsMap();
  return s.portal_url?.trim() || capturedBaseUrl || "https://admin.simplekitchenprep.com";
}

// Return the from-address for subscription emails
async function getSmtpFromEmail(): Promise<string> {
  const s = await getSettingsMap();
  return s.smtp_from || process.env.SMTP_FROM_EMAIL || "";
}

function getThursdayReminderDependencies() {
  return {
    getSettings: getSettingsMap,
    getTransporter: getSmtpTransporter,
    getFromEmail: getSmtpFromEmail,
    getPortalBaseUrl,
    log: (message: string) => log(message, "sync"),
  };
}

// Return the active Stripe secret key (DB settings → env var → undefined if not configured)
async function getActiveStripeSecretKey(): Promise<string | undefined> {
  const s = await getSettingsMap();
  const mode = s.stripe_mode || "test";
  const dbKey = mode === "live" ? s.stripe_live_secret_key : s.stripe_test_secret_key;
  if (dbKey && dbKey.trim()) return dbKey.trim();
  return process.env.STRIPE_SECRET_KEY;
}

// Return the active Stripe publishable key
async function getActiveStripePublishableKey(): Promise<string> {
  const s = await getSettingsMap();
  const mode = s.stripe_mode || "test";
  const dbKey = mode === "live" ? s.stripe_live_publishable_key : s.stripe_test_publishable_key;
  if (dbKey && dbKey.trim()) return dbKey.trim();
  return process.env.STRIPE_PUBLISHABLE_KEY || "";
}

function getWooOrderNote(wooOrder: any): string | null {
  const deliveryNotes = typeof wooOrder?.delivery_notes === "string"
    ? wooOrder.delivery_notes.trim()
    : "";
  if (deliveryNotes) return deliveryNotes;

  const customerNote = typeof wooOrder?.customer_note === "string"
    ? wooOrder.customer_note.trim()
    : "";
  return customerNote || null;
}

function getWooPaidTotal(wooOrder: any): string | null {
  if (!wooOrder.date_paid && !wooOrder.date_paid_gmt) return null;
  if (wooOrder.status === "refunded") return null;
  const total = Number(wooOrder.total);
  if (!Number.isFinite(total) || total < 0) return null;
  const refunds = Array.isArray(wooOrder.refunds) ? wooOrder.refunds : [];
  let refunded = 0;
  for (const refund of refunds) {
    const amount = Number(refund.total);
    if (!Number.isFinite(amount)) return null; // Cannot claim a paid balance without the refund value.
    refunded += Math.abs(amount);
  }
  return Math.max(0, total - refunded).toFixed(2);
}

function isValidWooWebhookSignature(rawBody: Buffer | undefined, signature: string | undefined): boolean {
  const secret = process.env.WC_WEBHOOK_SECRET;
  if (!secret || !rawBody || !signature) return false;

  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("base64");
  const expectedBuffer = Buffer.from(expected);
  const receivedBuffer = Buffer.from(signature);
  return expectedBuffer.length === receivedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
}

async function performSync() {
  if (syncInProgress) {
    log("Auto-sync: skipping, previous sync still in progress", "sync");
    return;
  }
  syncInProgress = true;
  lastOrderSyncStartedAt = new Date().toISOString();
  lastOrderSyncError = null;
  try {
    log("Auto-sync: starting order sync...", "sync");
    const fourWeeksAgo = new Date();
    fourWeeksAgo.setDate(fourWeeksAgo.getDate() - 28);
    const params: Record<string, string> = {
      status: "processing,completed,on-hold,refunded,cancelled",
      after: fourWeeksAgo.toISOString(),
    };
    const wooOrders = await fetchWooOrders(params);
    let imported = 0;
    let updated = 0;

    for (const wo of wooOrders) {
      const existing = await storage.getOrderByWooId(wo.id);
      const shipping = wo.shipping || {};
      const billing = wo.billing || {};
      const customerName = `${shipping.first_name || billing.first_name || ""} ${shipping.last_name || billing.last_name || ""}`.trim() || "Unknown";
      const address = [
        shipping.address_1 || billing.address_1,
        shipping.address_2 || billing.address_2,
        shipping.city || billing.city,
        shipping.postcode || billing.postcode,
        shipping.country || billing.country,
      ].filter(Boolean).join(", ");

      const fulfillmentType = detectFulfillmentType(wo);

      const wooNote = getWooOrderNote(wo);

      const orderData: Record<string, any> = {
        wooId: wo.id,
        customerName,
        customerEmail: billing.email || null,
        deliveryAddress: address || null,
        orderDate: new Date(wo.date_created),
        status: wo.status,
        fulfillmentType,
        isManual: false,
        shippingTotal: String(parseFloat(wo.shipping_total || "0").toFixed(2)),
        wooPaidTotal: getWooPaidTotal(wo),
      };

      if (existing) {
        if (!existing.deliveryLat || !existing.deliveryLng) {
          orderData.deliveryLat = null;
          orderData.deliveryLng = null;
        }
        // Sync WooCommerce customer note; preserve any manually-added note if WooCommerce has none
        if (wooNote) {
          orderData.notes = wooNote;
        } else if (!existing.notes) {
          orderData.notes = null;
        }
        await storage.updateOrder(existing.id, orderData);
        // If admin has manually corrected this order's items, preserve them — skip WC re-import
        if (!(existing as any).portalOverridden) {
          // Preserve any portal-added items before clearing WooCommerce items
          const portalItems = await storage.getPortalAddedItems(existing.id);
          await storage.deleteOrderItemsByOrderId(existing.id);
          for (const item of wo.line_items || []) {
            let product = await storage.getProductByWooId(item.product_id);
            if (!product && item.variation_id) product = await storage.getProductByWooId(item.variation_id);
            await storage.createOrderItem({
              orderId: existing.id,
              productId: product?.id || null,
              productName: decodeHtmlEntities(item.name),
              quantity: item.quantity,
              price: String(item.total || "0"),
            });
          }
          for (const pi of portalItems) {
            await storage.createOrderItem({
              orderId: existing.id,
              productId: pi.productId,
              productName: pi.productName,
              quantity: pi.quantity,
              price: pi.price ?? "0",
              portalAdded: true,
            });
          }
        }
        updated++;
      } else {
        // Re-check immediately before insert — guards against concurrent syncs on multiple instances
        const recheckExisting = await storage.getOrderByWooId(wo.id);
        if (recheckExisting) {
          // Another instance already created this order — skip to avoid duplicate
          updated++;
          continue;
        }
        orderData.notes = wooNote;
        // Reuse geocoords from the customer's most recent previous order if address matches
        const prevAddr = await storage.getCustomerDeliveryAddress(
          billing.email || "",
          customerName
        );
        if (prevAddr?.deliveryLat && prevAddr?.deliveryLng &&
            prevAddr.deliveryAddress?.trim().toLowerCase() === (address || "").trim().toLowerCase()) {
          orderData.deliveryLat = prevAddr.deliveryLat;
          orderData.deliveryLng = prevAddr.deliveryLng;
        } else {
          orderData.deliveryLat = null;
          orderData.deliveryLng = null;
        }
        const order = await storage.createOrder(orderData);
        for (const item of wo.line_items || []) {
          const product = await storage.getProductByWooId(item.product_id);
          await storage.createOrderItem({
            orderId: order.id,
            productId: product?.id || null,
            productName: decodeHtmlEntities(item.name),
            quantity: item.quantity,
            price: String(item.total || "0"),
          });
        }
        imported++;
        // Safe by default: testing mode redirects all notifications to the alias;
        // manually-entered shop orders never reach this WooCommerce sync path.
        const email = String(billing.email || "").trim().toLowerCase();
        const categoryNames = (wo.line_items || []).map((i:any) => String(i.name || "").toLowerCase());
        const customerFacing = email && !categoryNames.some((n:string)=>/^(shop|wholesale|custom order)/.test(n));
        if(customerFacing){
          const base=await storage.getSetting("customer_portal_url") || "https://admin.simplekitchenprep.com/my";
          await createCustomerAlert(email,"Your order is with us","We've received your order #"+String(wo.number||wo.id)+". Follow your upcoming delivery in My Simple Kitchen.","order-received:"+String(wo.id));
          await sendCustomerPortalNotification(email,"Welcome to My Simple Kitchen",customerEmailContent("welcome",{link:base}),"welcome:"+email);
          await sendCustomerPortalNotification(email,"We've received your Simple Kitchen order",customerEmailContent("order",{link:base,orderNumber:String(wo.number||wo.id)}),"order-created:"+wo.id);
        }
      }
    }

    lastOrderSyncSummary = { imported, updated, total: wooOrders.length };
    lastOrderSyncCompletedAt = new Date().toISOString();
    log(`Auto-sync complete: imported=${imported}, updated=${updated}, total=${wooOrders.length}`, "sync");
    const upgraded = await persistDeliveryUpgrades();
    if (upgraded > 0) log(`Auto-sync: persisted delivery upgrade for ${upgraded} order(s)`, "sync");
    // After sync, auto-send any subscription invite emails that are still pending
    await autoSendSubscriptionInvites();
    // Auto-send invites + payments for manual subscribers
    await runSubscriberSync();
    // Background geocode any unresolved addresses for this week (fire-and-forget)
    backgroundGeocodeOrders().catch(() => {});
  } catch (error: any) {
    lastOrderSyncError = error?.message || String(error);
    lastOrderSyncCompletedAt = new Date().toISOString();
    log(`Auto-sync failed: ${lastOrderSyncError}`, "sync");
  } finally {
    syncInProgress = false;
  }
}

let geocodeInProgress = false;

async function backgroundGeocodeOrders() {
  if (geocodeInProgress) return;
  geocodeInProgress = true;
  try {
    const windowFrom = new Date();
    windowFrom.setDate(windowFrom.getDate() - 14);
    const windowTo = new Date();
    windowTo.setDate(windowTo.getDate() + 14);

    const ordersList = await storage.getOrders(windowFrom, windowTo);
    const ungeocoded = ordersList.filter(order => {
      if (!order.deliveryAddress || order.fulfillmentType === "collection") return false;
      const lat = order.deliveryLat ? Number.parseFloat(order.deliveryLat) : null;
      const lng = order.deliveryLng ? Number.parseFloat(order.deliveryLng) : null;
      return !isPlausibleDeliveryCoordinate(lat, lng);
    });

    if (ungeocoded.length === 0) return;
    log(`Geocoding ${ungeocoded.length} unresolved/invalid address(es) in background...`, "sync");

    let resolved = 0;
    for (const order of ungeocoded) {
      try {
        const result = await geocodeUkAddress(order.deliveryAddress!);
        if (result.lat !== null && result.lng !== null) {
          await storage.updateOrder(order.id, {
            deliveryLat: String(result.lat),
            deliveryLng: String(result.lng),
          });
          resolved++;
        } else if (order.deliveryLat || order.deliveryLng) {
          // Clear previously cached bad coordinates so they never appear on the map.
          await storage.updateOrder(order.id, {
            deliveryLat: null,
            deliveryLng: null,
          } as any);
        }
        await new Promise(r => setTimeout(r, 1100));
      } catch {
        // Keep this address unresolved rather than persisting a dubious location.
      }
    }

    if (resolved > 0) {
      log(`Background geocoding complete: ${resolved}/${ungeocoded.length} resolved`, "sync");
    }
  } finally {
    geocodeInProgress = false;
  }
}

// Dedicated interval for subscriber sync — runs independently of WooCommerce sync_enabled
let subscriberSyncInterval: ReturnType<typeof setInterval> | null = null;
const SUBSCRIBER_SYNC_INTERVAL_MS = 30 * 60 * 1000; // every 30 minutes

function startSubscriberSyncScheduler() {
  if (subscriberSyncInterval) clearInterval(subscriberSyncInterval);
  subscriberSyncInterval = setInterval(() => {
    runSubscriberSync().catch((err) => log(`Subscriber sync error: ${err.message}`, "sync"));
  }, SUBSCRIBER_SYNC_INTERVAL_MS);
  // Run once shortly after startup
  setTimeout(() => runSubscriberSync().catch((err) => log(`Subscriber sync error: ${err.message}`, "sync")), 10000);
}

// ── Scheduled Saturday 1pm London-time product sync ───────────────────────────
let productSyncInterval: ReturnType<typeof setInterval> | null = null;
let lastProductSyncDate: string | null = null;

function getLondonDateParts(): { day: number; hour: number; dateStr: string } {
  const now = new Date();
  const londonDate = new Date(now.toLocaleString("en-US", { timeZone: "Europe/London" }));
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateStr = `${londonDate.getFullYear()}-${pad(londonDate.getMonth() + 1)}-${pad(londonDate.getDate())}`;
  return { day: londonDate.getDay(), hour: londonDate.getHours(), dateStr };
}

async function runProductSync(): Promise<{ imported: number; updated: number; movedToBlankWeek: number; total: number }> {
  const wooProducts = await fetchWooProducts({ status: "any" });
  const allWooProducts: any[] = [];
  for (const wp of wooProducts) {
    allWooProducts.push(wp);
    if (wp.type && wp.type.includes("variable")) {
      const variations = await fetchWooVariations(wp.id, wp);
      allWooProducts.push(...variations);
    }
  }
  let imported = 0, updated = 0, movedToBlankWeek = 0;
  const syncedWooIds = new Set(allWooProducts.map(wp => wp.id));
  for (const wp of allWooProducts) {
    const existing = await storage.getProductByWooId(wp.id);
    let name = decodeHtmlEntities(wp.name || wp._parentName || "");
    if (wp._parentName && wp.attributes?.length) {
      const attrs = wp.attributes.map((a: any) => a.option).filter(Boolean).join(", ");
      if (attrs) name = `${decodeHtmlEntities(wp._parentName)} - ${attrs}`;
    }
    const categorySource = (wp.categories?.length ? wp.categories : wp._parentCategories) || [];
    const categoryNames = categorySource
      .map((category: any) => String(category?.name || "").trim())
      .filter(Boolean);
    const weekCategory = categoryNames.find((category: string) => /^Week\s+[1-6]$/i.test(category));

    const productData = {
      wooId: wp.id,
      name,
      price: String(wp.price || "0"),
      imageUrl: (wp.images?.[0]?.src || wp._parentImages?.[0]?.src) || null,
      category: weekCategory || categoryNames[0] || null,
    };
    if (existing) {
      await storage.updateProduct(existing.id, productData);
      updated++;
    } else {
      await storage.createProduct(productData);
      imported++;
    }
  }

  // Keep products that have disappeared from WooCommerce for historical orders and
  // ingredient records, but remove them from the rotating menu by clearing their
  // category. This places them in the blank week instead of leaving stale meals
  // in an active Week 1–6 category.
  const storedProducts = await storage.getProducts();
  for (const product of storedProducts) {
    if (product.wooId !== null && !syncedWooIds.has(product.wooId) && product.category !== null) {
      await storage.updateProduct(product.id, { category: null });
      movedToBlankWeek++;
    }
  }

  return { imported, updated, movedToBlankWeek, total: allWooProducts.length };
}

const subscriptionMenuSyncedCategories = new Set<string>();

async function getStrictSubscriptionWeekProducts(categoryName: string) {
  // Never block a customer-facing menu request on a network-wide WooCommerce sync.
  // Import jobs already refresh product data in the background. Return the latest
  // locally persisted catalogue immediately, including historical invitation weeks.
  const allProducts = await storage.getProducts();
  return allProducts.filter(
    p => (p.category || "").trim().toLowerCase() === categoryName.trim().toLowerCase()
  );
}

const RECIPE_COSTS_URL = "https://kitchen.simplekitchenprep.com/api/recipe-costs";
const RECIPE_COST_MATCH_THRESHOLD = 0.99;

type RecipeCostIngredient = {
  ingredient?: unknown;
  quantity?: unknown;
  unit?: unknown;
  costPerUnit?: unknown;
};

type RecipeCostRecord = {
  dishName?: unknown;
  ingredients?: unknown;
};

type RecipeCostMatchSelection = {
  recipeIndex: number;
  productId: number;
};

type RecipeCostMatchCandidate = {
  productId: number;
  productName: string;
  confidence: number;
};

type RecipeCostPreviewRow = {
  recipeIndex: number;
  recipeName: string;
  ingredientCount: number;
  valid: boolean;
  suggestedProductId: number | null;
  suggestedProductName: string | null;
  suggestedConfidence: number;
  focusProductId: number | null;
  focusProductName: string | null;
  focusConfidence: number;
  candidates: RecipeCostMatchCandidate[];
};

function normalizeRecipeName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nameSimilarity(a: string, b: string): number {
  const left = normalizeRecipeName(a);
  const right = normalizeRecipeName(b);
  if (!left || !right) return 0;
  if (left === right) return 1;

  const previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      current[j] = left[i - 1] === right[j - 1]
        ? previous[j - 1]
        : Math.min(previous[j - 1] + 1, previous[j] + 1, current[j - 1] + 1);
    }
    for (let j = 0; j <= right.length; j++) previous[j] = current[j];
  }
  return 1 - previous[right.length] / Math.max(left.length, right.length);
}

async function fetchRecipeCosts(): Promise<RecipeCostRecord[]> {
  const response = await fetch(RECIPE_COSTS_URL);
  if (!response.ok) {
    throw new Error(`Recipe cost API error (${response.status})`);
  }
  const payload = await response.json();
  if (!Array.isArray(payload)) {
    throw new Error("Recipe cost API returned an invalid response");
  }
  return payload as RecipeCostRecord[];
}

function scoreRecipeProducts(recipeName: string, localProducts: Awaited<ReturnType<typeof storage.getProducts>>) {
  return localProducts
    .map(product => ({
      product,
      score: nameSimilarity(recipeName, product.name),
    }))
    .sort((a, b) => b.score - a.score);
}

async function getRecipeCostPreview(preferredProductIds: number[] = []): Promise<{
  threshold: number;
  products: Array<{ id: number; name: string }>;
  recipes: RecipeCostPreviewRow[];
}> {
  const recipes = await fetchRecipeCosts();
  const localProducts = await storage.getProducts();
  const preferredIdSet = new Set(preferredProductIds);
  const focusProducts = preferredProductIds.length > 0
    ? localProducts.filter(product => preferredIdSet.has(product.id))
    : localProducts;

  const rows: RecipeCostPreviewRow[] = recipes.map((recipe, recipeIndex) => {
    const recipeName = typeof recipe.dishName === "string" ? recipe.dishName.trim() : "";
    const sourceIngredients = Array.isArray(recipe.ingredients)
      ? recipe.ingredients as RecipeCostIngredient[]
      : [];

    const scored = recipeName ? scoreRecipeProducts(recipeName, localProducts) : [];
    const focusScored = recipeName ? scoreRecipeProducts(recipeName, focusProducts) : [];
    const best = scored[0];
    const focusBest = focusScored[0];
    const valid = Boolean(recipeName && sourceIngredients.length > 0);

    // When the caller supplies a current-week product set, only auto-select a
    // high-confidence match from that set. This prevents hidden historical
    // products from being imported when the user is reviewing one week's menu.
    const autoBest = preferredProductIds.length > 0 ? focusBest : best;
    const autoMatch = valid && autoBest && autoBest.score >= RECIPE_COST_MATCH_THRESHOLD
      ? autoBest
      : null;

    return {
      recipeIndex,
      recipeName: recipeName || `Recipe #${recipeIndex + 1}`,
      ingredientCount: sourceIngredients.length,
      valid,
      suggestedProductId: autoMatch?.product.id ?? null,
      suggestedProductName: autoMatch?.product.name ?? null,
      suggestedConfidence: autoBest?.score ?? 0,
      focusProductId: focusBest?.product.id ?? null,
      focusProductName: focusBest?.product.name ?? null,
      focusConfidence: focusBest?.score ?? 0,
      candidates: scored.slice(0, 8).map(({ product, score }) => ({
        productId: product.id,
        productName: product.name,
        confidence: score,
      })),
    };
  });

  return {
    threshold: RECIPE_COST_MATCH_THRESHOLD,
    products: localProducts
      .map(product => ({ id: product.id, name: product.name }))
      .sort((a, b) => {
        const aPreferred = preferredIdSet.has(a.id);
        const bPreferred = preferredIdSet.has(b.id);
        if (aPreferred !== bPreferred) return aPreferred ? -1 : 1;
        return a.name.localeCompare(b.name);
      }),
    recipes: rows,
  };
}

async function importRecipeCosts(
  manualMatches?: RecipeCostMatchSelection[],
): Promise<{
  matchedRecipes: number;
  matchedProducts: number;
  importedIngredients: number;
  unmatchedRecipes: string[];
  results: Array<{
    recipeName: string;
    productId: number | null;
    productName: string | null;
    confidence: number;
    ingredientLines: number;
    status: "imported" | "skipped";
    reason?: string;
  }>;
}> {
  const recipes = await fetchRecipeCosts();
  const localProducts = await storage.getProducts();
  const unmatchedRecipes: string[] = [];
  const results: Array<{
    recipeName: string;
    productId: number | null;
    productName: string | null;
    confidence: number;
    ingredientLines: number;
    status: "imported" | "skipped";
    reason?: string;
  }> = [];

  const manualMode = Array.isArray(manualMatches);
  const manualMap = new Map<number, number>(
    (manualMatches ?? [])
      .filter(match => Number.isInteger(match.recipeIndex) && Number.isInteger(match.productId))
      .map(match => [match.recipeIndex, match.productId]),
  );

  let matchedRecipes = 0;
  let matchedProducts = 0;
  let importedIngredients = 0;

  for (let recipeIndex = 0; recipeIndex < recipes.length; recipeIndex++) {
    const recipe = recipes[recipeIndex];
    const recipeName = typeof recipe.dishName === "string" ? recipe.dishName.trim() : "";
    const sourceIngredients = Array.isArray(recipe.ingredients)
      ? recipe.ingredients as RecipeCostIngredient[]
      : [];

    if (!recipeName || sourceIngredients.length === 0) {
      if (recipeName) unmatchedRecipes.push(recipeName);
      results.push({
        recipeName: recipeName || `Recipe #${recipeIndex + 1}`,
        productId: null,
        productName: null,
        confidence: 0,
        ingredientLines: 0,
        status: "skipped",
        reason: !recipeName ? "Missing recipe name" : "No ingredient lines supplied",
      });
      continue;
    }

    const scored = scoreRecipeProducts(recipeName, localProducts);
    const best = scored[0];

    let matchingProducts: typeof scored = [];

    if (manualMode) {
      const selectedProductId = manualMap.get(recipeIndex);
      if (selectedProductId == null) {
        unmatchedRecipes.push(recipeName);
        results.push({
          recipeName,
          productId: null,
          productName: null,
          confidence: best?.score ?? 0,
          ingredientLines: 0,
          status: "skipped",
          reason: "No product selected",
        });
        continue;
      }

      const selected = scored.find(({ product }) => product.id === selectedProductId);
      if (!selected) {
        unmatchedRecipes.push(recipeName);
        results.push({
          recipeName,
          productId: selectedProductId,
          productName: null,
          confidence: 0,
          ingredientLines: 0,
          status: "skipped",
          reason: "Selected product no longer exists",
        });
        continue;
      }

      matchingProducts = [selected];
    } else {
      if (!best || best.score < RECIPE_COST_MATCH_THRESHOLD) {
        unmatchedRecipes.push(recipeName);
        results.push({
          recipeName,
          productId: best?.product.id ?? null,
          productName: best?.product.name ?? null,
          confidence: best?.score ?? 0,
          ingredientLines: 0,
          status: "skipped",
          reason: `Best match below ${Math.round(RECIPE_COST_MATCH_THRESHOLD * 100)}% confidence`,
        });
        continue;
      }

      matchingProducts = scored.filter(({ score, product }) =>
        score >= RECIPE_COST_MATCH_THRESHOLD &&
        normalizeRecipeName(product.name) === normalizeRecipeName(best.product.name)
      );
    }

    matchedRecipes++;

    for (const { product, score } of matchingProducts) {
      await storage.deleteIngredientsByProductId(product.id);

      let productIngredientCount = 0;
      for (const sourceIngredient of sourceIngredients) {
        const ingredientName = typeof sourceIngredient.ingredient === "string"
          ? sourceIngredient.ingredient.trim()
          : "";
        const quantity = Number(sourceIngredient.quantity);
        const unit = typeof sourceIngredient.unit === "string" ? sourceIngredient.unit.trim() : "";
        const costPerUnit = Number(sourceIngredient.costPerUnit);

        if (!ingredientName || !Number.isFinite(quantity) || !unit) {
          continue;
        }

        const costPerG = Number.isFinite(costPerUnit) ? String(costPerUnit) : null;
        await storage.createIngredient({
          productId: product.id,
          name: ingredientName,
          quantityPerUnit: String(quantity),
          unit,
          costPerG,
        });

        if (costPerG !== null) {
          await storage.upsertStandardIngredient(ingredientName, costPerG, unit);
        }

        productIngredientCount++;
      }

      matchedProducts++;
      importedIngredients += productIngredientCount;
      results.push({
        recipeName,
        productId: product.id,
        productName: product.name,
        confidence: score,
        ingredientLines: productIngredientCount,
        status: "imported",
      });
    }
  }

  return { matchedRecipes, matchedProducts, importedIngredients, unmatchedRecipes, results };
}

function startProductSyncScheduler() {
  if (productSyncInterval) clearInterval(productSyncInterval);
  // Check every 5 minutes whether it's Saturday 1pm London time and we haven't synced today
  productSyncInterval = setInterval(() => {
    const { day, hour, dateStr } = getLondonDateParts();
    if (day === 6 && hour === 13 && lastProductSyncDate !== dateStr) {
      lastProductSyncDate = dateStr;
      log(`Scheduled product sync: triggered (Saturday 1pm London time)`, "sync");
      runProductSync()
        .then(({ imported, updated, movedToBlankWeek, total }) =>
          log(`Scheduled product sync complete — imported=${imported}, updated=${updated}, movedToBlankWeek=${movedToBlankWeek}, total=${total}`, "sync"))
        .catch((err) => log(`Scheduled product sync failed: ${err.message}`, "sync"));
    }
  }, 5 * 60 * 1000);
}

async function startAutoSync() {
  if (syncInterval) {
    clearInterval(syncInterval);
    syncInterval = null;
  }
  if (startupTimeout) {
    clearTimeout(startupTimeout);
    startupTimeout = null;
  }

  const settingsMap = await getSettingsMap();
  const enabled = settingsMap.sync_enabled === "true";
  let intervalMinutes = parseInt(settingsMap.sync_interval_minutes) || 60;
  intervalMinutes = Math.max(MIN_SYNC_INTERVAL, Math.min(MAX_SYNC_INTERVAL, intervalMinutes));

  if (enabled) {
    log(`Auto-sync enabled: every ${intervalMinutes} minutes`, "sync");
    syncInterval = setInterval(performSync, intervalMinutes * 60 * 1000);
    startupTimeout = setTimeout(performSync, 5000);
  } else {
    log("Auto-sync disabled", "sync");
    // Even when sync is off, still pre-geocode unresolved addresses at startup
    setTimeout(() => backgroundGeocodeOrders().catch(() => {}), 8000);
  }

  // Staff reminder runs independently of Woo syncing. Each Thursday at 5am
  // Europe/London, with database-backed duplicate protection across restarts.
  startThursdaySubscriptionReminder(getThursdayReminderDependencies());
  // Always run subscriber sync on its own schedule regardless of sync_enabled
  startSubscriberSyncScheduler();
  // Always run product sync scheduler (fires at 1pm London time every Saturday)
  startProductSyncScheduler();
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {

  // Capture base URL from the first request so auto-send emails have correct links
  app.use((req, _res, next) => {
    if (!capturedBaseUrl) {
      const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
      capturedBaseUrl = `${proto}://${req.headers.host}`;
    }
    next();
  });

  const userCount = await storage.countUsers();
  if (userCount === 0) {
    const bootstrapUsername = process.env.BOOTSTRAP_ADMIN_USERNAME?.trim();
    const bootstrapPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD;

    if (!bootstrapUsername || !bootstrapPassword || bootstrapPassword.length < 12) {
      throw new Error(
        "No portal users exist. Restore the production database or set BOOTSTRAP_ADMIN_USERNAME and a BOOTSTRAP_ADMIN_PASSWORD of at least 12 characters.",
      );
    }

    const hashedPassword = await bcrypt.hash(bootstrapPassword, 12);
    await storage.createUser({ username: bootstrapUsername, password: hashedPassword });
    log(`Created bootstrap admin user (username: ${bootstrapUsername})`, "auth");
  }


  app.get("/api/system/status", async (_req, res) => {
    const startedAt = Date.now();
    try {
      const [dbResult, settingsMap, stripeSecret, stripePublishable] = await Promise.all([
        pool.query<{
          database: string;
          user: string;
          serverVersion: string;
          sizeBytes: string;
          serverTime: Date;
          orders: number;
          products: number;
          users: number;
          subscribers: number;
        }>(`
          SELECT
            current_database() AS "database",
            current_user AS "user",
            current_setting('server_version') AS "serverVersion",
            pg_database_size(current_database())::text AS "sizeBytes",
            NOW() AS "serverTime",
            (SELECT COUNT(*)::int FROM orders) AS "orders",
            (SELECT COUNT(*)::int FROM products) AS "products",
            (SELECT COUNT(*)::int FROM users) AS "users",
            (SELECT COUNT(*)::int FROM subscribers) AS "subscribers"
        `),
        getSettingsMap(),
        getActiveStripeSecretKey(),
        getActiveStripePublishableKey(),
      ]);

      const db = dbResult.rows[0];
      const smtpConfigured = Boolean(
        (settingsMap.smtp_host || process.env.SMTP_HOST) &&
        (settingsMap.smtp_user || process.env.SMTP_USER) &&
        (settingsMap.smtp_pass || process.env.SMTP_PASS) &&
        (settingsMap.smtp_from || process.env.SMTP_FROM_EMAIL)
      );
      const wooConfigured = Boolean(
        process.env.WC_STORE_URL &&
        process.env.WC_CONSUMER_KEY &&
        process.env.WC_CONSUMER_SECRET
      );
      const stripeConfigured = Boolean(stripeSecret && stripePublishable);

      res.json({
        status: "ok",
        checkedAt: new Date().toISOString(),
        responseMs: Date.now() - startedAt,
        deployment: {
          platform: process.env.DEPLOYMENT_PLATFORM || "Plesk / Docker",
          environment: process.env.NODE_ENV || "unknown",
          service: process.env.APP_SERVICE_NAME || "Simple Kitchen Admin",
          hostname: process.env.HOSTNAME || null,
        },
        runtime: {
          node: process.version,
          uptimeSeconds: Math.floor(process.uptime()),
          memory: {
            rssBytes: process.memoryUsage().rss,
            heapUsedBytes: process.memoryUsage().heapUsed,
            heapTotalBytes: process.memoryUsage().heapTotal,
          },
        },
        database: {
          connected: true,
          name: db.database,
          user: db.user,
          serverVersion: db.serverVersion,
          sizeBytes: Number(db.sizeBytes),
          serverTime: db.serverTime,
          counts: {
            orders: db.orders,
            products: db.products,
            users: db.users,
            subscribers: db.subscribers,
          },
        },
        integrations: {
          woocommerce: {
            configured: wooConfigured,
            storeUrl: process.env.WC_STORE_URL || null,
          },
          smtp: {
            configured: smtpConfigured,
            host: settingsMap.smtp_host || process.env.SMTP_HOST || null,
            from: settingsMap.smtp_from || process.env.SMTP_FROM_EMAIL || null,
          },
          stripe: {
            configured: stripeConfigured,
            mode: settingsMap.stripe_mode || "test",
          },
          webhooks: {
            wooCommerceConfigured: Boolean(process.env.WC_WEBHOOK_SECRET),
            stripeSubscriberConfigured: Boolean(process.env.STRIPE_SUBSCRIBER_WEBHOOK_SECRET),
          },
        },
        sync: {
          enabled: settingsMap.sync_enabled === "true",
          intervalMinutes: Math.max(
            MIN_SYNC_INTERVAL,
            Math.min(MAX_SYNC_INTERVAL, parseInt(settingsMap.sync_interval_minutes) || 60),
          ),
          inProgress: syncInProgress,
          subscriberSyncInProgress,
          geocodeInProgress,
          lastStartedAt: lastOrderSyncStartedAt,
          lastCompletedAt: lastOrderSyncCompletedAt,
          lastError: lastOrderSyncError,
          lastSummary: lastOrderSyncSummary,
        },
      });
    } catch (error: any) {
      log(`System status check failed: ${error?.message || error}`, "status");
      res.status(503).json({
        status: "degraded",
        checkedAt: new Date().toISOString(),
        responseMs: Date.now() - startedAt,
        deployment: {
          platform: process.env.DEPLOYMENT_PLATFORM || "Plesk / Docker",
          environment: process.env.NODE_ENV || "unknown",
          service: process.env.APP_SERVICE_NAME || "Simple Kitchen Admin",
        },
        database: {
          connected: false,
        },
        error: "A system dependency is unavailable",
      });
    }
  });

  // Password is factor one only. No full session until an enrolled MFA
  // method is verified or the first method is securely enrolled.
  const loginAttempts = new Map<string, { attempts: number; blockedUntil: number; lastAttempt: number }>();
  app.post("/api/auth/login", async (req, res) => {
    try {
      const username = String(req.body?.username || "").trim();
      const password = String(req.body?.password || "");
      if (!username || !password) return res.status(400).json({ message: "Username and password are required" });
      const ip = req.ip || "unknown";
      const key = crypto.createHash("sha256").update(ip + ":" + username.toLowerCase()).digest("hex");
      const found = loginAttempts.get(key);
      const previous = found && Date.now() - found.lastAttempt < 15 * 60000 ? found : undefined;
      if (previous && previous.blockedUntil > Date.now()) {
        return res.status(429).json({ message: "Too many attempts. Try again in 15 minutes." });
      }
      const user = await storage.getUserByUsername(username);
      const valid = user ? await bcrypt.compare(password, user.password) : false;
      if (!valid) {
        const attempts = (previous ? previous.attempts : 0) + 1;
        loginAttempts.set(key, { attempts, blockedUntil: attempts >= 8 ? Date.now() + 15 * 60000 : 0, lastAttempt: Date.now() });
        return res.status(401).json({ message: "Invalid credentials" });
      }
      loginAttempts.delete(key);
      return beginPasswordMfa(req, res, user!.id);
    } catch {
      return res.status(500).json({ message: "Unable to sign in. Please try again." });
    }
  });

  registerStaffMfa(app, {
    getTransporter: getSmtpTransporter,
    getFromEmail: getSmtpFromEmail,
    getSettings: getSettingsMap,
  });

  app.post("/api/auth/logout", (req, res) => {
    req.session.destroy(() => {
      res.json({ message: "Logged out" });
    });
  });

  app.get("/api/auth/logo", async (_req, res) => {
    try {
      const logo = await storage.getSetting("logo");
      if (logo) {
        res.json({ logo });
      } else {
        res.status(404).json({ logo: null });
      }
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/auth/me", async (req, res) => {
    if (!req.session.userId || !req.session.mfaVerified) {
      return res.status(401).json({ message: "Multi-factor verification required" });
    }
    const user = await storage.getUserById(req.session.userId);
    if (!user) {
      return res.status(401).json({ message: "User not found" });
    }
    res.json({ id: user.id, username: user.username });
  });

  app.get("/api/users", async (_req, res) => {
    try {
      const usersList = await storage.getUsers();
      res.json(usersList.map(u => ({ id: u.id, username: u.username })));
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/users", async (req, res) => {
    try {
      const { username, password } = req.body;
      if (!username || !password) {
        return res.status(400).json({ message: "Username and password are required" });
      }
      if (password.length < 12) {
        return res.status(400).json({ message: "Password must be at least 12 characters" });
      }
      const existing = await storage.getUserByUsername(username);
      if (existing) {
        return res.status(409).json({ message: "Username already exists" });
      }
      const hashedPassword = await bcrypt.hash(password, 10);
      const user = await storage.createUser({ username, password: hashedPassword });
      res.json({ id: user.id, username: user.username });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/users/:id", async (req, res) => {
    try {
      const count = await storage.countUsers();
      if (count <= 1) {
        return res.status(400).json({ message: "Cannot delete the last user" });
      }
      await storage.deleteUser(req.params.id);
      res.json({ message: "User deleted" });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/products", async (_req, res) => {
    try {
      const products = await storage.getProducts();
      res.json(products);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/current-week", async (_req, res) => {
    try {
      const { weekNumber, categoryName } = await getCurrentWeekInfo();
      const allProducts = await storage.getProducts();
      const weekProducts = allProducts.filter(p => p.category === categoryName);
      const meals = weekProducts.filter(p => Math.abs(parseFloat(p.price || "0") - 7.75) < 0.01).sort((a, b) => a.name.localeCompare(b.name));
      const extras = weekProducts.filter(p => { const pr = parseFloat(p.price || "0"); return pr > 0 && Math.abs(pr - 7.75) >= 0.01; }).sort((a, b) => a.name.localeCompare(b.name));
      const week1ReferenceDate = await storage.getSetting("week1ReferenceDate");
      res.json({ weekNumber, categoryName, meals, extras, week1ReferenceDate: week1ReferenceDate || null });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/products/current-week", async (_req, res) => {
    try {
      const { categoryName } = await getCurrentWeekInfo();
      const allProducts = await storage.getProducts();
      const weekProducts = allProducts.filter(p => p.category === categoryName);
      res.json(weekProducts);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/products/:id", async (req, res) => {
    try {
      const product = await storage.getProduct(parseInt(req.params.id));
      if (!product) return res.status(404).json({ message: "Product not found" });
      res.json(product);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/products/:id/ingredients", async (req, res) => {
    try {
      const ingredientsList = await storage.getIngredients(parseInt(req.params.id));
      res.json(ingredientsList);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/products/:id/ingredients", async (req, res) => {
    try {
      const productId = parseInt(req.params.id);
      const ingredientsList = req.body.ingredients as Array<{ name: string; quantityPerUnit: string; unit: string; costPerG?: string }>;
      await storage.deleteIngredientsByProductId(productId);
      const created = [];
      for (const ing of ingredientsList) {
        const result = await storage.createIngredient({
          productId,
          name: ing.name,
          quantityPerUnit: ing.quantityPerUnit,
          unit: ing.unit,
          costPerG: ing.costPerG || null,
        });
        created.push(result);
        // Auto-upsert into standard ingredients library if costPerG is present
        if (ing.costPerG && ing.name.trim()) {
          await storage.upsertStandardIngredient(ing.name.trim(), ing.costPerG, ing.unit || "g");
        }
      }
      res.json(created);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/recipe-costs/preview", async (req, res) => {
    try {
      const preferredProductIds = typeof req.query.productIds === "string"
        ? req.query.productIds
            .split(",")
            .map(value => Number.parseInt(value, 10))
            .filter(value => Number.isInteger(value) && value > 0)
        : [];

      res.json(await getRecipeCostPreview(preferredProductIds));
    } catch (error: any) {
      res.status(502).json({ message: error.message });
    }
  });

  app.post("/api/recipe-costs/import", async (req, res) => {
    try {
      const matches = Array.isArray(req.body?.matches)
        ? req.body.matches as RecipeCostMatchSelection[]
        : undefined;
      res.json(await importRecipeCosts(matches));
    } catch (error: any) {
      res.status(502).json({ message: error.message });
    }
  });

  registerKitchenAuditRoutes(app);
  registerSubscriptionOrderRepair(app, getWeekRange);
  registerOperationsAssistant(app);
  registerDebugExport(app);
  registerOrderActions(app);
  registerCustomerPortal(app);
  await setupDispatchTables();
  registerDispatch(app);
  await setupShopReturnTables();
  registerShopReturns(app);

  app.get("/api/woo-connection", async (req, res) => {
    if(!req.session?.userId)return res.status(401).json({message:"Unauthorized"});
    try { const c=await wooCredentials();res.setHeader("Cache-Control","no-store");res.json({url:c.url,hasKey:!!c.key,hasSecret:!!c.secret}); }
    catch(e:any){res.status(500).json({message:e.message})}
  });
  app.post("/api/woo-connection", async (req,res) => {
    if(!req.session?.userId)return res.status(401).json({message:"Unauthorized"});
    try {
      const {url,key,secret}=req.body||{};
      if(typeof url!=="string"||typeof key!=="string"||typeof secret!=="string")return res.status(400).json({message:"Invalid connection fields"});
      await saveWooCredentials({url,key,secret});res.json({success:true});
    } catch(e:any){res.status(400).json({message:e.message})}
  });
  app.post("/api/woo-connection/test", async(req,res)=>{
    if(!req.session?.userId)return res.status(401).json({message:"Unauthorized"});
    try {const response=await wooFetch("system_status");res.json({success:true,environment:response?.environment?.site_url||"Connected",note:"Read connection verified. Refund permissions require a separate transaction test."});}
    catch(e:any){res.status(502).json({message:e.message})}
  });


  app.get("/api/orders", async (req, res) => {
    try {
      const from = req.query.from ? new Date(req.query.from as string) : undefined;
      const to = req.query.to ? new Date(req.query.to as string) : undefined;
      const ordersList = await storage.getOrders(from, to);

      // Batch-fetch all items in a single query instead of one per order (N+1 → 1)
      const itemsMap = await storage.getOrderItemsBatch(ordersList.map(o => o.id));
      const ordersWithItems = ordersList.map(order => ({
        ...order,
        items: itemsMap.get(order.id) ?? [],
      }));
      if (req.query.category !== "xmas") applyAddDeliveryUpgrades(ordersWithItems);

      // Annotate orders with pending (paid but unprocessed) addon links
      const pendingLinks = await storage.getPendingAddonLinks();
      const pendingByOrderId = new Map(pendingLinks.map(l => [l.orderId, l.token]));

      // Build subscription-stamp annotation: map stamped order ID → parent WooCommerce order total
      const allInvites = await storage.getSubscriptionInvites();
      const stampedToParentId = new Map<number, number>();
      for (const invite of allInvites) {
        if ((invite as any).selectionsOrderId && invite.orderId) {
          stampedToParentId.set((invite as any).selectionsOrderId, invite.orderId);
        }
        if ((invite as any).tuesdaySelectionsOrderId && invite.orderId) {
          stampedToParentId.set((invite as any).tuesdaySelectionsOrderId, invite.orderId);
        }
      }
      // Batch-fetch parent order items for subscription-stamp annotation
      const parentIds = [...new Set(stampedToParentId.values())];
      const parentItemsMap = await storage.getOrderItemsBatch(parentIds);
      const parentIdToTotal = new Map<number, number>();
      for (const parentId of parentIds) {
        const parentItems = parentItemsMap.get(parentId) ?? [];
        const parentOrder = ordersList.find(o => o.id === parentId);
        const itemsTotal = parentItems.reduce((s, i) => s + parseFloat(i.price || "0"), 0);
        const shipping = parseFloat((parentOrder as any)?.shippingTotal || "0");
        parentIdToTotal.set(parentId, itemsTotal + shipping);
      }

      const annotated = ordersWithItems.map(o => {
        const parentId = stampedToParentId.get(o.id);
        return {
          ...o,
          isSubscriptionStamped: stampedToParentId.has(o.id),
          parentOrderTotal: parentId != null ? (parentIdToTotal.get(parentId) ?? null) : null,
          pendingAddonToken: pendingByOrderId.get(o.id) ?? null,
        };
      });

      const productsForCategories = await storage.getProducts();
      const byProductId = new Map(productsForCategories.map(p => [p.id, p]));
      const byProductName = new Map(productsForCategories.map(p => [p.name.trim().toLowerCase(),p]));
      const isXmas = (item: {productId?:number|null;productName:string}) => {
        const p = (item.productId ? byProductId.get(item.productId) : undefined) || byProductName.get(item.productName.trim().toLowerCase());
        return /(^|\W)(xmas|christmas)(\W|$)/i.test(p?.category || "");
      };
      const category = req.query.category === "xmas" ? "xmas" : "regular";
      // Split line items rather than entire orders, preserving mixed purchases.
      // Christmas uses the shared rule (category, name or festive bundle).
      const visibleOrders = category === "xmas"
        ? christmasOnly(annotated, productsForCategories)
        : annotated.map(o => ({ ...o, items: o.items.filter(i => !isXmas(i)) })).filter(o => o.items.length > 0);
      res.json(visibleOrders);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/orders", async (req, res) => {
    try {
      // Staff-added orders may target the selected historical/current week.
      // Customer checkouts and their Thursday cutoff are unchanged.
      const { items, saveAsConsistent, manualWeekStart, ...orderData } = req.body || {};
      if (!orderData.customerName || typeof orderData.customerName !== "string") {
        return res.status(400).json({ message: "Customer name is required" });
      }
      let resolvedOrderDate: Date;
      let wasAddedAfterCutoff = false;
      if (manualWeekStart !== undefined) {
        // UK calendar Saturday supplied by the Orders filter. Saturday 12:00Z
        // is safely within the same Sat–Thu production window, even in BST.
        if (typeof manualWeekStart !== "string" ||
            !/^\d{4}-\d{2}-\d{2}$/.test(manualWeekStart) ||
            orderData.orderDate !== undefined) {
          return res.status(400).json({ message: "Choose one valid Saturday production week" });
        }
        const anchor = new Date(manualWeekStart + "T12:00:00.000Z");
        if (Number.isNaN(anchor.getTime()) || anchor.getUTCDay() !== 6 ||
            anchor.toISOString().slice(0, 10) !== manualWeekStart) {
          return res.status(400).json({ message: "Production week must start on a Saturday" });
        }
        if (Math.abs(Date.now() - anchor.getTime()) > 370 * 86400000) {
          return res.status(400).json({ message: "Selected production week is outside the one-year limit" });
        }
        resolvedOrderDate = anchor;
        const chosenWeek = operationalWeekByKey(manualWeekStart);
        wasAddedAfterCutoff = !!chosenWeek && Date.now() > chosenWeek.ordersClose.getTime();
      } else if (orderData.orderDate) {
        // Existing internal callers can still provide explicit dates.
        resolvedOrderDate = new Date(orderData.orderDate);
        if (Number.isNaN(resolvedOrderDate.getTime()))
          return res.status(400).json({ message: "Invalid manual order date" });
      } else {
        // Legacy callers: after Wednesday's close, anchor to the week's Saturday noon.
        resolvedOrderDate = staffOrderDate(operationalWeek(0));
      }
      const order = await storage.createOrder({
        ...orderData,
        isManual: true,
        orderDate: resolvedOrderDate,
      });
      if (items && Array.isArray(items)) {
        for (const item of items) {
          await storage.createOrderItem({
            orderId: order.id,
            productId: item.productId || null,
            productName: item.productName,
            quantity: item.quantity,
            price: item.price || "0",
          });
        }
      }
      if (saveAsConsistent !== false) {
        const isTuesdayOrder = orderData.isTuesday === true;
        const allRecurring = await storage.getRecurringOrders();
        const existing = allRecurring.find(
          ro => ro.customerName.toLowerCase() === orderData.customerName.toLowerCase()
            && ro.isTuesday === isTuesdayOrder
        );
        if (!existing) {
          const ro = await storage.createRecurringOrder({
            customerName: orderData.customerName,
            deliveryAddress: orderData.deliveryAddress || null,
            fulfillmentType: orderData.fulfillmentType || "collection",
            active: true,
            isTuesday: isTuesdayOrder,
            notes: orderData.notes || null,
          });
          if (items && Array.isArray(items)) {
            for (const item of items) {
              if (item.productName?.trim()) {
                await storage.createRecurringOrderItem({
                  recurringOrderId: ro.id,
                  productName: item.productName,
                  quantity: item.quantity || 1,
                });
              }
            }
          }
        }
      }
      const orderItems = await storage.getOrderItems(order.id);
      if (wasAddedAfterCutoff) {
        // Record late staff adjustments, without altering the customer's
        // original order notes or payment/subscription data.
        await pool.query(
          "INSERT INTO order_action_audit (order_id, actor_id, action, details) VALUES ($1,$2,$3,$4)",
          [order.id, String(req.session.userId), "manual_order_after_cutoff",
            JSON.stringify({ weekStart: manualWeekStart, isTuesday: !!order.isTuesday })],
        ).catch((error: any) => {
          log("Late manual order audit failed for #" + order.id + ": " + String(error?.message || error), "orders");
        });
      }
      res.json({ ...order, items: orderItems, addedAfterCutoff: wasAddedAfterCutoff });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.patch("/api/orders/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const existing = await storage.getOrder(id);
      if (!existing) {
        return res.status(404).json({ message: "Order not found" });
      }
      if (!existing.isManual) {
        return res.status(400).json({ message: "Only manual orders can be edited" });
      }

      const { items, ...updates } = req.body;

      const orderUpdate: any = {};
      if (updates.customerName !== undefined) orderUpdate.customerName = updates.customerName;
      if (updates.deliveryAddress !== undefined) orderUpdate.deliveryAddress = updates.deliveryAddress;
      if (updates.fulfillmentType !== undefined) orderUpdate.fulfillmentType = updates.fulfillmentType;
      if (updates.status !== undefined) orderUpdate.status = updates.status;
      if (updates.isTuesday !== undefined) orderUpdate.isTuesday = updates.isTuesday;
      if (updates.notes !== undefined) orderUpdate.notes = updates.notes;
      if (updates.cashAmount !== undefined) orderUpdate.cashAmount = updates.cashAmount;
      if (updates.paymentMethod !== undefined) orderUpdate.paymentMethod = updates.paymentMethod;
      if (updates.orderDate !== undefined) orderUpdate.orderDate = new Date(updates.orderDate);

      const updated = await storage.updateOrder(id, orderUpdate);

      if (items && Array.isArray(items)) {
        await storage.deleteOrderItemsByOrderId(id);
        for (const item of items) {
          await storage.createOrderItem({
            orderId: id,
            productId: item.productId || null,
            productName: item.productName,
            quantity: item.quantity,
            price: item.price || "0",
          });
        }
      }

      const orderItems = await storage.getOrderItems(id);
      res.json({ ...updated, items: orderItems });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.patch("/api/orders/:id/items", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { items } = req.body;

      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ message: "At least one item required" });
      }

      const order = await storage.getOrder(id);
      if (!order) return res.status(404).json({ message: "Order not found" });

      const addonItems = await storage.getPortalAddedItems(id);

      await storage.deleteOrderItemsByOrderId(id);

      for (const item of items) {
        if (!item.productName?.trim()) continue;
        await storage.createOrderItem({
          orderId: id,
          productId: null,
          productName: item.productName.trim(),
          quantity: parseInt(item.quantity, 10) || 1,
          price: String(item.price ?? "7.75"),
        });
      }

      for (const addon of addonItems) {
        await storage.createOrderItem({
          orderId: id,
          productId: addon.productId,
          productName: addon.productName,
          quantity: addon.quantity,
          price: addon.price ?? "0",
          portalAdded: true,
        });
      }

      await storage.setOrderPortalOverridden(id, true);

      const updatedItems = await storage.getOrderItems(id);
      res.json({ success: true, items: updatedItems });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.patch("/api/orders/:id/packing", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const existing = await storage.getOrder(id);
      if (!existing) return res.status(404).json({ message: "Order not found" });
      const updates: any = {};
      if (req.body.readyToPack !== undefined) updates.readyToPack = req.body.readyToPack;
      if (req.body.paymentMethod !== undefined) updates.paymentMethod = req.body.paymentMethod;
      if (req.body.cashAmount !== undefined) updates.cashAmount = req.body.cashAmount;
      const updated = await storage.updateOrder(id, updates);
      res.json(updated);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // An admin can remove a locally-created, unpaid manual/stamped order only.
  // Never hard-delete WooCommerce financial records, subscription selections,
  // addon payments or dispatch activity.
  app.delete("/api/orders/:id", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ message: "Not authenticated" });
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1 || req.query.confirm !== String(id)) {
      return res.status(400).json({ message: "Confirm the exact order number before deleting" });
    }
    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const found = await client.query(
        "SELECT id, customer_name, order_date, status, is_manual, woo_id, woo_paid_total, cash_amount, payment_method FROM orders WHERE id=$1 FOR UPDATE",
        [id]
      );
      if (found.rowCount === 0) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(404).json({ message: "Order not found or already removed" });
      }
      const order = found.rows[0];
      if (!order.is_manual || order.woo_id != null) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(403).json({ message: "Website/WooCommerce orders cannot be deleted here. Use Cancel or Refund & Cancel instead." });
      }
      const linked = await client.query(`
        SELECT
          EXISTS (SELECT 1 FROM subscription_invites
            WHERE order_id=$1 OR selections_order_id=$1 OR tuesday_selections_order_id=$1) AS subscription,
          EXISTS (SELECT 1 FROM addon_links WHERE order_id=$1) AS addon,
          EXISTS (SELECT 1 FROM dispatch_assignments WHERE order_id=$1) AS dispatch,
          EXISTS (SELECT 1 FROM dispatch_events WHERE order_id=$1) AS dispatch_event,
          EXISTS (SELECT 1 FROM dispatch_delivery_proofs WHERE order_id=$1) AS delivery_proof
      `, [id]);
      const refs = linked.rows[0];
      if (refs.subscription || refs.addon || refs.dispatch || refs.dispatch_event || refs.delivery_proof) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(409).json({
          message: refs.subscription
            ? "This stamped order belongs to a subscription. Manage it from Subscriptions to avoid breaking meal selections."
            : refs.addon
              ? "This order has an add-on payment link and cannot be permanently removed."
              : "This order has dispatch or delivery history and cannot be permanently removed.",
        });
      }
      if (Number(order.woo_paid_total || 0) > 0 ||
          Number(order.cash_amount || 0) > 0 ||
          ["completed", "delivered", "refunded"].includes(String(order.status).toLowerCase())) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return res.status(409).json({
          message: "This order has recorded payment or completion history. Use Cancel to retain its audit trail.",
        });
      }
      // Keep a durable record of who removed the order without retaining an
      // operational order that would affect kitchen totals, routes and labels.
      const items = await client.query(
        "SELECT product_name, quantity FROM order_items WHERE order_id=$1 ORDER BY id",
        [id]
      );
      await client.query(
        "INSERT INTO order_action_audit (order_id, actor_id, action, details) VALUES ($1,$2,$3,$4)",
        [id, String(req.session.userId), "delete_manual_order",
          JSON.stringify({
            customerName: order.customer_name,
            orderDate: order.order_date,
            productSummary: items.rows,
          })]
      );
      await client.query("DELETE FROM order_items WHERE order_id=$1", [id]);
      const deleted = await client.query(
        "DELETE FROM orders WHERE id=$1 AND is_manual=TRUE AND woo_id IS NULL RETURNING id",
        [id]
      );
      if (deleted.rowCount !== 1) throw new Error("Manual order changed during deletion");
      await client.query("COMMIT");
      transactionOpen = false;
      log(`Manual order #${id} removed by admin ${req.session.userId}`, "orders");
      res.json({ success: true, id, deleted: true });
    } catch (error: any) {
      if (transactionOpen) await client.query("ROLLBACK").catch(() => {});
      if (error?.code === "23503") {
        return res.status(409).json({ message: "Another part of the system references this order. It cannot be safely deleted." });
      }
      log(`Manual order #${id} deletion failed: ${error?.message || error}`, "orders");
      res.status(500).json({ message: "Could not delete manual order. Check server logs." });
    } finally {
      client.release();
    }
  });

  app.get("/api/order-items", async (req, res) => {
    try {
      const from = req.query.from ? new Date(req.query.from as string) : undefined;
      const to = req.query.to ? new Date(req.query.to as string) : undefined;
      const items = await storage.getOrderItemsByDateRange(from, to);
      res.json(items);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/product-totals", async (req, res) => {
    try {
      const from = req.query.from ? new Date(req.query.from as string) : undefined;
      const to = req.query.to ? new Date(req.query.to as string) : undefined;
      const sourceFilter = parseSourceFilter(req.query.source as string | undefined);
      let items = await storage.getOrderItemsByDateRange(from, to);
      const christmasProducts = (await storage.getProducts()).filter(p=>/(^|\W)(xmas|christmas)(\W|$)/i.test(p.category||""));
      const christmasIds = new Set(christmasProducts.map(p=>p.id));
      const christmasNames = new Set(christmasProducts.map(p=>p.name.trim().toLowerCase()));
      items = items.filter(i=>!(i.productId && christmasIds.has(i.productId)) && !christmasNames.has(i.productName.trim().toLowerCase()));
      if (sourceFilter) {
        items = items.filter(item => matchesSource(item, sourceFilter));
      }
      const includeManualStock = !sourceFilter || sourceFilter.manual;
      const manualQtys = (includeManualStock ? await storage.getManualQuantities(from, to) : []).filter(m=>!christmasIds.has(m.productId));

      type ProductTotalEntry = {
        productName: string;
        productId: number | null;
        totalOrdered: number;
        manualQuantity: number;
        customerBreakdown: Record<string, number>;
      };
      const totals: Record<string, ProductTotalEntry> = {};
      for (const item of items) {
        const key = item.productName;
        if (!totals[key]) {
          totals[key] = { productName: key, productId: item.productId, totalOrdered: 0, manualQuantity: 0, customerBreakdown: {} };
        }
        totals[key].totalOrdered += item.quantity;
        const cName = (item.customerName || "Unknown").trim();
        totals[key].customerBreakdown[cName] = (totals[key].customerBreakdown[cName] || 0) + item.quantity;
      }
      for (const mq of manualQtys) {
        const product = await storage.getProduct(mq.productId);
        if (product) {
          const key = product.name;
          if (!totals[key]) {
            totals[key] = { productName: key, productId: product.id, totalOrdered: 0, manualQuantity: 0, customerBreakdown: {} };
          }
          totals[key].manualQuantity += mq.quantity;
        }
      }

      res.json(Object.values(totals).map(({ customerBreakdown, ...rest }) => ({
        ...rest,
        customerBreakdown: Object.entries(customerBreakdown)
          .map(([customerName, quantity]) => ({ customerName, quantity }))
          .sort((a, b) => b.quantity - a.quantity),
      })));
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/ingredient-summary", async (req, res) => {
    try {
      const from = req.query.from ? new Date(req.query.from as string) : undefined;
      const to = req.query.to ? new Date(req.query.to as string) : undefined;
      const sourceFilter = parseSourceFilter(req.query.source as string | undefined);
      let items = await storage.getOrderItemsByDateRange(from, to);
      const christmasProducts = (await storage.getProducts()).filter(p=>/(^|\W)(xmas|christmas)(\W|$)/i.test(p.category||""));
      const christmasIds = new Set(christmasProducts.map(p=>p.id));
      const christmasNames = new Set(christmasProducts.map(p=>p.name.trim().toLowerCase()));
      items = items.filter(i=>!(i.productId && christmasIds.has(i.productId)) && !christmasNames.has(i.productName.trim().toLowerCase()));
      if (sourceFilter) {
        items = items.filter(item => matchesSource(item, sourceFilter));
      }
      const includeManualStock = !sourceFilter || sourceFilter.manual;
      const manualQtys = (includeManualStock ? await storage.getManualQuantities(from, to) : []).filter(m=>!christmasIds.has(m.productId));
      const allIngredients = await storage.getAllIngredients();
      const allProducts = await storage.getProducts();

      // Group quantities by product name so duplicate product IDs for the same name are merged
      const quantsByName: Record<string, number> = {};
      for (const item of items) {
        const name = (item.productName || "").toLowerCase().trim();
        if (name) quantsByName[name] = (quantsByName[name] || 0) + item.quantity;
      }
      for (const mq of manualQtys) {
        const product = allProducts.find(p => p.id === mq.productId);
        if (product) {
          const name = product.name.toLowerCase().trim();
          quantsByName[name] = (quantsByName[name] || 0) + mq.quantity;
        }
      }
      // Build name lookup per product ID for ingredient resolution
      const nameByProductId: Record<number, string> = {};
      for (const p of allProducts) nameByProductId[p.id] = p.name.toLowerCase().trim();

      const summary: Record<string, { name: string; totalQuantity: number; unit: string }> = {};
      // Track ingredient+productName combos to avoid double-counting from duplicate products
      const seenIngredient = new Set<string>();
      for (const ingredient of allIngredients) {
        const productName = nameByProductId[ingredient.productId];
        if (!productName) continue;
        const ingNameNorm = ingredient.name.toLowerCase().trim();
        const ingUnitNorm = ingredient.unit.toLowerCase().trim();
        const dedupeKey = `${productName}|${ingNameNorm}|${ingUnitNorm}`;
        if (seenIngredient.has(dedupeKey)) continue;
        seenIngredient.add(dedupeKey);
        const productQty = quantsByName[productName] || 0;
        if (productQty > 0) {
          const key = `${ingNameNorm}_${ingUnitNorm}`;
          const needed = productQty * parseFloat(ingredient.quantityPerUnit);
          if (!summary[key]) {
            summary[key] = { name: ingredient.name, totalQuantity: 0, unit: ingredient.unit };
          }
          summary[key].totalQuantity += needed;
        }
      }

      res.json(Object.values(summary).sort((a, b) => a.name.localeCompare(b.name)));
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/ingredient-breakdown", async (req, res) => {
    try {
      const from = req.query.from ? new Date(req.query.from as string) : undefined;
      const to = req.query.to ? new Date(req.query.to as string) : undefined;
      const sourceFilter = parseSourceFilter(req.query.source as string | undefined);
      let items = await storage.getOrderItemsByDateRange(from, to);
      if (sourceFilter) {
        items = items.filter(item => matchesSource(item, sourceFilter));
      }
      const includeManualStock = !sourceFilter || sourceFilter.manual;
      const manualQtys = includeManualStock ? await storage.getManualQuantities(from, to) : [];
      const allIngredients = await storage.getAllIngredients();
      const allProducts = await storage.getProducts();

      // Group quantities by product name so duplicate product IDs for the same name are merged
      const quantsByName2: Record<string, number> = {};
      for (const item of items) {
        const name = (item.productName || "").toLowerCase().trim();
        if (name) quantsByName2[name] = (quantsByName2[name] || 0) + item.quantity;
      }
      for (const mq of manualQtys) {
        const product = allProducts.find(p => p.id === mq.productId);
        if (product) {
          const name = product.name.toLowerCase().trim();
          quantsByName2[name] = (quantsByName2[name] || 0) + mq.quantity;
        }
      }

      // Deduplicate products by name — keep the first occurrence per name
      const seenProductNames = new Set<string>();
      const uniqueProducts = allProducts.filter(p => {
        const key = p.name.toLowerCase().trim();
        if (seenProductNames.has(key)) return false;
        seenProductNames.add(key);
        return true;
      });

      // Build ingredients per unique product (deduplicated by name+unit within each product name)
      const ingredientsByProductName: Record<string, typeof allIngredients> = {};
      const seenIngredientKeys = new Set<string>();
      for (const ing of allIngredients) {
        const product = allProducts.find(p => p.id === ing.productId);
        if (!product) continue;
        const productName = product.name.toLowerCase().trim();
        const dedupe = `${productName}|${ing.name.toLowerCase().trim()}|${ing.unit.toLowerCase().trim()}`;
        if (seenIngredientKeys.has(dedupe)) continue;
        seenIngredientKeys.add(dedupe);
        if (!ingredientsByProductName[productName]) ingredientsByProductName[productName] = [];
        ingredientsByProductName[productName].push(ing);
      }

      const productBreakdowns: Array<{
        productId: number;
        productName: string;
        orderedQuantity: number;
        ingredients: Array<{
          name: string;
          quantityPerUnit: string;
          unit: string;
          totalNeeded: number;
          costPerG: string | null;
          costPerMeal: number | null;
          totalCost: number | null;
        }>;
      }> = [];

      const grandTotals: Record<string, { name: string; totalQuantity: number; unit: string; totalCost: number | null }> = {};

      for (const product of uniqueProducts) {
        const productNameKey = product.name.toLowerCase().trim();
        const pIngredients = ingredientsByProductName[productNameKey];
        if (!pIngredients || pIngredients.length === 0) continue;
        const orderedQty = quantsByName2[productNameKey] || 0;

        productBreakdowns.push({
          productId: product.id,
          productName: product.name,
          orderedQuantity: orderedQty,
          ingredients: pIngredients.map(ing => {
            const totalNeeded = orderedQty * parseFloat(ing.quantityPerUnit);
            const key = `${ing.name.toLowerCase().trim()}_${ing.unit.toLowerCase().trim()}`;
            const costPerG = (ing as any).costPerG != null ? String((ing as any).costPerG) : null;
            const costPerMeal = costPerG != null ? parseFloat(costPerG) * parseFloat(ing.quantityPerUnit) : null;
            const totalCost = costPerG != null ? totalNeeded * parseFloat(costPerG) : null;
            if (!grandTotals[key]) {
              grandTotals[key] = { name: ing.name, totalQuantity: 0, unit: ing.unit, totalCost: null };
            }
            grandTotals[key].totalQuantity += totalNeeded;
            if (totalCost != null) {
              grandTotals[key].totalCost = (grandTotals[key].totalCost ?? 0) + totalCost;
            }
            return {
              name: ing.name,
              quantityPerUnit: ing.quantityPerUnit,
              unit: ing.unit,
              totalNeeded,
              costPerG,
              costPerMeal,
              totalCost,
            };
          }),
        });
      }

      productBreakdowns.sort((a, b) => {
        if (a.orderedQuantity > 0 && b.orderedQuantity === 0) return -1;
        if (a.orderedQuantity === 0 && b.orderedQuantity > 0) return 1;
        return a.productName.localeCompare(b.productName);
      });

      res.json({
        products: productBreakdowns,
        grandTotals: Object.values(grandTotals).sort((a, b) => a.name.localeCompare(b.name)),
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/ingredient-names", async (_req, res) => {
    try {
      const [allIngredients, standards] = await Promise.all([
        storage.getAllIngredients(),
        storage.getStandardIngredients(),
      ]);
      // Deduplicate case-insensitively, preserving first-seen display name
      const nameMap = new Map<string, string>();
      const unitMap = new Map<string, string>();
      for (const i of allIngredients) {
        const nk = i.name.toLowerCase().trim();
        if (!nameMap.has(nk)) nameMap.set(nk, i.name.trim());
        const uk = i.unit.toLowerCase().trim();
        if (!unitMap.has(uk)) unitMap.set(uk, i.unit.trim());
      }
      const uniqueNames = Array.from(nameMap.values()).sort();
      const uniqueUnits = Array.from(unitMap.values()).sort();
      res.json({ names: uniqueNames, units: uniqueUnits, standards });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/standard-ingredients", async (_req, res) => {
    try {
      res.json(await storage.getStandardIngredients());
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/standard-ingredients", async (req, res) => {
    try {
      const { name, costPerG, unit } = req.body;
      if (!name || !costPerG || !unit) return res.status(400).json({ message: "name, costPerG and unit are required" });
      const result = await storage.upsertStandardIngredient(name.trim(), costPerG, unit);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.put("/api/standard-ingredients/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { name, costPerG, unit } = req.body;
      const updated = await storage.updateStandardIngredient(id, {
        ...(name !== undefined ? { name: name.trim() } : {}),
        ...(costPerG !== undefined ? { costPerG } : {}),
        ...(unit !== undefined ? { unit } : {}),
      });
      if (!updated) return res.status(404).json({ message: "Not found" });
      res.json(updated);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/standard-ingredients/:id", async (req, res) => {
    try {
      await storage.deleteStandardIngredient(parseInt(req.params.id));
      res.json({ ok: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/manual-quantities", async (req, res) => {
    try {
      const from = req.query.from ? new Date(req.query.from as string) : undefined;
      const to = req.query.to ? new Date(req.query.to as string) : undefined;
      const quantities = await storage.getManualQuantities(from, to);
      res.json(quantities);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/manual-quantities", async (req, res) => {
    try {
      const { productId, quantity } = req.body;
      if (!productId || !quantity || typeof quantity !== "number" || quantity < 1) {
        return res.status(400).json({ message: "Valid productId and quantity (>= 1) are required" });
      }
      const mq = await storage.createManualQuantity({
        productId,
        quantity,
        date: req.body.date ? new Date(req.body.date) : new Date(),
        note: req.body.note || null,
      });
      res.json(mq);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/manual-quantities/:id", async (req, res) => {
    try {
      await storage.deleteManualQuantity(parseInt(req.params.id));
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Manual sync is asynchronous: product variations and individual order item
  // writes can exceed reverse-proxy request timeouts. Query status separately.
  type ManualSyncState = {
    running: boolean; phase: string; startedAt: string | null; finishedAt: string | null;
    result: any; error: string | null; jobId: number; elapsedMs: number;
  };
  let manualSync: ManualSyncState = {running:false,phase:"idle",startedAt:null,finishedAt:null,result:null,error:null,jobId:0,elapsedMs:0};
  let manualSyncSeq = 0;
  function runManualSync() {
    if(manualSync.running)return manualSync;
    const id=++manualSyncSeq;
    manualSync={running:true,phase:"Fetching WooCommerce products and variations",startedAt:new Date().toISOString(),finishedAt:null,result:null,error:null,jobId:id,elapsedMs:0};
    const started=Date.now();
    void (async()=>{
      try {
        const products=await runProductSync();
        manualSync.phase="Fetching WooCommerce orders and importing order items";
        const orders=await importManualWooOrders();
        manualSync.result={products,orders};
        manualSync.phase="Complete";
      } catch(e:any){
        manualSync.error=String(e?.message||e);
        const failedPhase=manualSync.phase;
        manualSync.phase="Failed";
        log("Manual WooCommerce sync failed at "+failedPhase+": "+manualSync.error,"sync");
      } finally {
        manualSync.running=false;manualSync.finishedAt=new Date().toISOString();manualSync.elapsedMs=Date.now()-started;
      }
    })();
    return manualSync;
  }
  async function importManualWooOrders(after?: string) {
    try {
      const params: Record<string, string> = { status: "processing,completed,on-hold" };
      if (after) {
        params.after = after;
      } else {
        const fourWeeksAgo = new Date();
        fourWeeksAgo.setDate(fourWeeksAgo.getDate() - 28);
        params.after = fourWeeksAgo.toISOString();
      }
      const wooOrders = await fetchWooOrders(params);
      let imported = 0;
      let updated = 0;

      for (const wo of wooOrders) {
        const existing = await storage.getOrderByWooId(wo.id);
        const shipping = wo.shipping || {};
        const billing = wo.billing || {};
        const customerName = `${shipping.first_name || billing.first_name || ""} ${shipping.last_name || billing.last_name || ""}`.trim() || "Unknown";
        const address = [
          shipping.address_1 || billing.address_1,
          shipping.address_2 || billing.address_2,
          shipping.city || billing.city,
          shipping.postcode || billing.postcode,
          shipping.country || billing.country,
        ].filter(Boolean).join(", ");

        const fulfillmentType = detectFulfillmentType(wo);
        const wooNote = getWooOrderNote(wo);

        const orderData: Record<string, any> = {
          wooId: wo.id,
          customerName,
          customerEmail: billing.email || null,
          deliveryAddress: address || null,
          orderDate: new Date(wo.date_created),
          status: wo.status,
          fulfillmentType,
          isManual: false,
          shippingTotal: String(parseFloat(wo.shipping_total || "0").toFixed(2)),
        wooPaidTotal: getWooPaidTotal(wo),
        };

        if (existing) {
          if (!existing.deliveryLat || !existing.deliveryLng) {
            orderData.deliveryLat = null;
            orderData.deliveryLng = null;
          }
          if (wooNote) {
            orderData.notes = wooNote;
          } else if (!existing.notes) {
            orderData.notes = null;
          }
          await storage.updateOrder(existing.id, orderData);
          // If admin has manually corrected this order's items, preserve them — skip WC re-import
          if (!(existing as any).portalOverridden) {
            // Preserve any portal-added items before clearing WooCommerce items
            const portalItems = await storage.getPortalAddedItems(existing.id);
            await storage.deleteOrderItemsByOrderId(existing.id);
            for (const item of wo.line_items || []) {
              const product = await storage.getProductByWooId(item.product_id);
              await storage.createOrderItem({
                orderId: existing.id,
                productId: product?.id || null,
                productName: decodeHtmlEntities(item.name),
                quantity: item.quantity,
                price: String(item.total || "0"),
              });
            }
            for (const pi of portalItems) {
              await storage.createOrderItem({
                orderId: existing.id,
                productId: pi.productId,
                productName: pi.productName,
                quantity: pi.quantity,
                price: pi.price ?? "0",
                portalAdded: true,
              });
            }
          }
          updated++;
        } else {
          // Re-check immediately before insert — guards against concurrent auto-sync
          // running in parallel with this manual sync creating the same order
          const recheckExisting = await storage.getOrderByWooId(wo.id);
          if (recheckExisting) {
            updated++;
            continue;
          }
          orderData.deliveryLat = null;
          orderData.deliveryLng = null;
          orderData.notes = wooNote;
          const order = await storage.createOrder(orderData);
          for (const item of wo.line_items || []) {
            let product = await storage.getProductByWooId(item.product_id);
            if (!product && item.variation_id) product = await storage.getProductByWooId(item.variation_id);
            await storage.createOrderItem({
              orderId: order.id,
              productId: product?.id || null,
              productName: decodeHtmlEntities(item.name),
              quantity: item.quantity,
              price: String(item.total || "0"),
            });
          }
          imported++;
        }
      }

      const upgraded = await persistDeliveryUpgrades();
      return { imported, updated, upgraded, total: wooOrders.length };
    } catch (error: any) {
      throw error;
    }
  }
  app.post("/api/woo/sync-start",(_req,res)=>{
    if(manualSync.running)return res.status(409).json({message:"A WooCommerce sync is already in progress",...manualSync});
    res.status(202).json(runManualSync());
  });
  app.get("/api/woo/sync-progress",(_req,res)=>{
    const started=manualSync.startedAt?new Date(manualSync.startedAt).getTime():0;
    res.setHeader("Cache-Control","no-store");
    res.json({...manualSync,elapsedMs:manualSync.running?Date.now()-started:manualSync.elapsedMs});
  });
  app.post("/api/woo/sync-orders",async(req,res)=>{
    try{res.json(await importManualWooOrders(typeof req.query.after==="string"?req.query.after:undefined))}catch(e:any){res.status(502).json({message:"WooCommerce order import failed: "+e.message})}
  });
  app.post("/api/woo/sync-products",async(_req,res)=>{
    try{res.json(await runProductSync())}catch(e:any){res.status(502).json({message:"WooCommerce product import failed: "+e.message})}
  });

  app.get("/api/delivery-addresses", async (req, res) => {
    try {
      const from = req.query.from ? new Date(req.query.from as string) : undefined;
      const to = req.query.to ? new Date(req.query.to as string) : undefined;
      const tuesdayFilter = req.query.tuesday as string | undefined;
      const xmasMode = req.query.mode === "xmas";
      const ordersList = await storage.getOrders(from, to);
      let filtered = ordersList;
      if (xmasMode) {
        // Christmas runs once for the season: no Saturday/Tuesday split.
      } else if (tuesdayFilter === "true") {
        filtered = ordersList.filter(o => o.isTuesday);
      } else if (tuesdayFilter === "false") {
        filtered = ordersList.filter(o => !o.isTuesday);
      }
      const ordersWithItems = await Promise.all(
        filtered.map(async (order) => {
          const items = await storage.getOrderItems(order.id);
          return { ...order, items };
        })
      );
      const christmasProducts = (await storage.getProducts()).filter(p=>/(^|\W)(xmas|christmas)(\W|$)/i.test(p.category||""));
      const christmasIds = new Set(christmasProducts.map(p=>p.id));
      const christmasNames = new Set(christmasProducts.map(p=>p.name.trim().toLowerCase()));
      // Holiday checkout sells bundles of sides; product imports may lose the WC category.
      // A multi-side festive bundle is never part of an ordinary Tue/Sat run.
      const festiveSideNames = [
        "garlic & herb roast potatoes", "potato dauphinoise",
        "honey roasted carrots & parsnips", "cauliflower cheese",
        "pigs in blankets", "sage & onion stuffing",
        "maple & bacon brussels sprouts", "braised red cabbage & apple",
      ];
      const normaliseFestive = (name:string) => name.toLowerCase().replace(/&amp;/g,"&").replace(/[^a-z0-9]+/g," ").trim();
      const festiveSideSet = new Set(festiveSideNames.map(normaliseFestive));
      const explicitChristmas = (i:{productId:number|null;productName:string}) =>
        Boolean((i.productId && christmasIds.has(i.productId)) ||
          christmasNames.has(i.productName.trim().toLowerCase()) ||
          /\b(christmas|xmas|festive bundle)\b/i.test(i.productName));
      if (xmasMode) {
        // Keep only the Christmas lines; ordinary meals stay on the Sat/Tue runs.
        const isXmasFor = christmasMatcher(await storage.getProducts());
        for (const o of ordersWithItems) o.items = o.items.filter(isXmasFor(o.items));
      } else {
        for (const o of ordersWithItems) {
          const matchedSides=o.items.filter(i=>festiveSideSet.has(normaliseFestive(i.productName)));
          const isHolidayBundle=matchedSides.length>=2;
          o.items=o.items.filter(i=>!explicitChristmas(i) &&
            !(isHolidayBundle && festiveSideSet.has(normaliseFestive(i.productName))));
        }
        applyAddDeliveryUpgrades(ordersWithItems);
      }
      // Exclude any order whose items are subscription products (they show via stamped manual orders instead)
      const isSubscriptionItem = (name: string) => isSubscriptionProductName(name);
      const isAddDeliveryOnly = (items: { productName: string }[]) =>
        items.length > 0 && items.every(i => i.productName.toLowerCase().includes("add delivery"));
      // Subscription-origin orders count as "website" for reconciliation
      const subscriptionOrderIds = await storage.getSubscriptionOriginOrderIds();
      const addresses = ordersWithItems
        .filter(o =>
          o.items.length > 0 && !["cancelled","refunded","failed","trash"].includes((o.status||"").toLowerCase()) && (o.deliveryAddress || o.fulfillmentType === "collection") &&
          !o.items.some(i => isSubscriptionItem(i.productName)) &&
          !isAddDeliveryOnly(o.items)
        )
        .map(o => {
          const fulfillment = (o.fulfillmentType === "delivery" || (!o.fulfillmentType && o.deliveryAddress))
            ? "delivery"
            : "collection";
          // Treat subscription-created orders as website (not custom) for reconciliation
          const effectiveIsManual = o.isManual && !subscriptionOrderIds.has(o.id);
          const storedLat = o.deliveryLat ? parseFloat(o.deliveryLat) : null;
          const storedLng = o.deliveryLng ? parseFloat(o.deliveryLng) : null;
          const coordsValid = isPlausibleDeliveryCoordinate(storedLat, storedLng);

          return {
            id: o.id,
            wooId: o.wooId,
            customerName: o.customerName,
            address: o.deliveryAddress,
            notes: (o.customerDeliveryInstructions || o.notes || "").trim() || null,
            lat: coordsValid ? storedLat : null,
            lng: coordsValid ? storedLng : null,
            fulfillment: fulfillment as "delivery" | "collection",
            isManual: effectiveIsManual,
            itemSummary: Object.entries(o.items.filter(i=>!/add\s+delivery|meal\s+subscription/i.test(i.productName)).reduce((acc:Record<string,number>,i)=>{acc[i.productName]=(acc[i.productName]||0)+i.quantity;return acc;},{})).map(([name,quantity])=>({name,quantity})),
            coordinateStatus: coordsValid ? "verified-local" : (storedLat !== null || storedLng !== null ? "recheck" : "missing"),
          };
        });
      res.json(addresses);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/geocode", async (req, res) => {
    try {
      const { address, orderId } = req.body;
      if (!address) return res.status(400).json({ message: "Address is required" });

      const result = await geocodeUkAddress(String(address));

      if (orderId) {
        if (result.lat !== null && result.lng !== null) {
          await storage.updateOrder(parseInt(orderId), {
            deliveryLat: String(result.lat),
            deliveryLng: String(result.lng),
          });
        } else {
          await storage.updateOrder(parseInt(orderId), {
            deliveryLat: null,
            deliveryLng: null,
          } as any);
        }
      }

      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/delivery-route/optimize", async (req, res) => {
    try {
      const rawStops = Array.isArray(req.body?.stops) ? req.body.stops : [];
      const stops = rawStops
        .map((stop: any) => ({
          id: Number(stop.id),
          lat: Number(stop.lat),
          lng: Number(stop.lng),
        }))
        .filter((stop: any) =>
          Number.isInteger(stop.id) &&
          isPlausibleDeliveryCoordinate(stop.lat, stop.lng)
        );

      if (stops.length === 0) {
        return res.json({
          source: "none",
          orderedStopIds: [],
          geometry: [],
          distanceMeters: 0,
          durationSeconds: 0,
          legs: [],
        });
      }

      // OSRM's public demo router uses OpenStreetMap's road graph, so the route
      // follows actual drivable roads instead of straight-line point hopping.
      // For a non-round-trip OSRM requires a fixed destination. Use the stop
      // furthest from the depot as the end point, which is a good delivery-route
      // heuristic and avoids finishing by doubling back across the service area.
      const furthestStop = [...stops].sort((a: any, b: any) =>
        haversineKm(DELIVERY_DEPOT.lat, DELIVERY_DEPOT.lng, b.lat, b.lng) -
        haversineKm(DELIVERY_DEPOT.lat, DELIVERY_DEPOT.lng, a.lat, a.lng)
      )[0];

      const orderedInputStops = [
        ...stops.filter((stop: any) => stop.id !== furthestStop.id),
        furthestStop,
      ];

      const coordinates = [
        `${DELIVERY_DEPOT.lng},${DELIVERY_DEPOT.lat}`,
        ...orderedInputStops.map((stop: any) => `${stop.lng},${stop.lat}`),
      ].join(";");

      const url =
        `https://router.project-osrm.org/trip/v1/driving/${coordinates}` +
        "?source=first&destination=last&roundtrip=false&overview=full&geometries=geojson&steps=false";

      const response = await fetch(url, {
        headers: { "User-Agent": "SimpleKitchenPrepDeliveryRoutes/1.0" },
      });

      if (!response.ok) {
        throw new Error(`OSRM routing error (${response.status})`);
      }

      const payload = await response.json() as any;
      const trip = payload?.trips?.[0];
      const waypoints = Array.isArray(payload?.waypoints) ? payload.waypoints : [];

      if (!trip || !Array.isArray(trip.geometry?.coordinates)) {
        throw new Error("Road router returned no usable trip");
      }

      const orderedStops = orderedInputStops
        .map((stop: any, inputIndex: number) => {
          const waypoint = waypoints[inputIndex + 1];
          return {
            stop,
            waypointIndex: Number.isInteger(waypoint?.waypoint_index)
              ? waypoint.waypoint_index
              : inputIndex + 1,
          };
        })
        .sort((a: any, b: any) => a.waypointIndex - b.waypointIndex)
        .map((entry: any) => entry.stop.id);

      const geometry = trip.geometry.coordinates.map((pair: number[]) => [pair[1], pair[0]]);

      res.json({
        source: "osrm",
        orderedStopIds: orderedStops,
        geometry,
        distanceMeters: Number(trip.distance || 0),
        durationSeconds: Number(trip.duration || 0),
        legs: Array.isArray(trip.legs)
          ? trip.legs.map((leg: any) => ({
              distanceMeters: Number(leg.distance || 0),
              durationSeconds: Number(leg.duration || 0),
            }))
          : [],
      });
    } catch (error: any) {
      // The client has a local fallback optimiser, so a public OSRM outage should
      // degrade gracefully rather than breaking the route page.
      res.status(502).json({ message: error.message });
    }
  });

  app.get("/api/settings", async (_req, res) => {
    try {
      const settingsMap = await getSettingsMap();
      const safe = {
        ...settingsMap,
        smtp_pass: settingsMap.smtp_pass ? "••••••••" : "",
        wc_admin_key: settingsMap.wc_admin_key ? "••••••••" : "",
        wc_admin_secret: settingsMap.wc_admin_secret ? "••••••••" : "",
        stripe_test_secret_key: settingsMap.stripe_test_secret_key ? "••••••••" : "",
        stripe_live_secret_key: settingsMap.stripe_live_secret_key ? "••••••••" : "",
      };
      res.json(safe);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/settings", async (req, res) => {
    try {
      const entries = req.body as Record<string, string>;
      const MASKED = "••••••••";
      for (const [key, value] of Object.entries(entries)) {
        if (!ALLOWED_SETTINGS_KEYS.has(key)) {
          return res.status(400).json({ message: `Unknown setting: ${key}` });
        }
        if ((key === "smtp_pass" || key === "stripe_test_secret_key" || key === "stripe_live_secret_key") && value === MASKED) {
          continue;
        }
        if (key === "sync_interval_minutes") {
          const v = parseInt(String(value));
          if (isNaN(v) || v < MIN_SYNC_INTERVAL || v > MAX_SYNC_INTERVAL) {
            return res.status(400).json({ message: `Sync interval must be between ${MIN_SYNC_INTERVAL} and ${MAX_SYNC_INTERVAL} minutes` });
          }
        }
        if (key === "sync_enabled" && value !== "true" && value !== "false") {
          return res.status(400).json({ message: "sync_enabled must be true or false" });
        }
        if (key === "subscription_staff_reminder_enabled" && value !== "true" && value !== "false") {
          return res.status(400).json({ message: "Staff reminder must be true or false" });
        }
        if (key === "subscription_staff_reminder_recipients") {
          try { parseSubscriptionStaffRecipients(String(value)); }
          catch (error: any) { return res.status(400).json({ message: error.message }); }
        }
        if (key.includes("_day")) {
          const v = parseInt(String(value));
          if (isNaN(v) || v < 0 || v > 6) {
            return res.status(400).json({ message: "Day must be 0-6 (Sunday-Saturday)" });
          }
        }
        if (key.includes("_hour")) {
          const v = parseInt(String(value));
          if (isNaN(v) || v < 0 || v > 24) {
            return res.status(400).json({ message: "Hour must be 0-24" });
          }
        }
        await storage.setSetting(key, String(value));
      }
      await startAutoSync();
      const settingsMap = await getSettingsMap();
      const safe = {
        ...settingsMap,
        smtp_pass: settingsMap.smtp_pass ? "••••••••" : "",
        stripe_test_secret_key: settingsMap.stripe_test_secret_key ? "••••••••" : "",
        stripe_live_secret_key: settingsMap.stripe_live_secret_key ? "••••••••" : "",
      };
      res.json(safe);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Admin-only internal reminder preview: no customer emails, no order
  // reconciliation, and no scheduled-send marker is modified.
  app.post("/api/settings/test-subscription-staff-reminder", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ message: "Not authenticated" });
    try {
      const result = await sendThursdayReminderTest(getThursdayReminderDependencies());
      res.json({ success: true, accepted: result.accepted, recipients: result.recipients });
    } catch (error: any) {
      res.status(502).json({ message: error?.message || "Internal reminder test failed" });
    }
  });

  // View the last few scheduled attempts, without exposing customer details.
  app.get("/api/settings/subscription-staff-reminder-status", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ message: "Not authenticated" });
    try {
      const rows = await pool.query(
        "SELECT reminder_date, sent_at, last_attempt_at, attempts, last_error " +
        "FROM subscription_staff_reminder_runs ORDER BY reminder_date DESC LIMIT 4"
      );
      res.setHeader("Cache-Control", "no-store");
      res.json(rows.rows);
    } catch (error: any) {
      res.status(500).json({ message: error?.message || "Could not load reminder status" });
    }
  });

  app.post("/api/settings/test-smtp", async (req, res) => {
    try {
      const { to } = req.body;
      if (!to?.trim()) return res.status(400).json({ message: "Please provide a recipient email address" });

      const transporter = await getSmtpTransporter();
      if (!transporter) return res.status(500).json({ message: "SMTP is not configured — fill in the SMTP settings and save first" });

      const fromEmail = await getSmtpFromEmail();
      const baseUrl = await getPortalBaseUrl();

      await transporter.sendMail({
        from: fromEmail || to.trim(),
        to: to.trim(),
        subject: "Simple Kitchen Prep — SMTP Test",
        html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #16a34a;">SMTP Test Successful</h2>
          <p>This is a test email from your Simple Kitchen Prep partner portal.</p>
          <p>If you received this, your SMTP settings are working correctly.</p>
          <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;" />
          <p style="color: #999; font-size: 12px;">Sent from: ${baseUrl}</p>
        </div>`,
      });

      res.json({ success: true, to: to.trim() });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/orders/export", async (req, res) => {
    try {
      const from = req.query.from ? new Date(req.query.from as string) : undefined;
      const to = req.query.to ? new Date(req.query.to as string) : undefined;
      const ordersList = await storage.getOrders(from, to);
      const ordersWithItems = await Promise.all(
        ordersList.map(async (order) => {
          const items = await storage.getOrderItems(order.id);
          return { ...order, items };
        })
      );
      applyAddDeliveryUpgrades(ordersWithItems);

      const allProductNames = Array.from(
        new Set(ordersWithItems.flatMap(o => o.items.map(i => i.productName)))
      ).sort();

      const rows: any[] = [];
      for (const order of ordersWithItems) {
        const row: any = {
          "Customer": order.customerName,
        };
        for (const name of allProductNames) {
          const qty = order.items.filter(i => i.productName === name).reduce((s, i) => s + i.quantity, 0);
          row[name] = qty > 0 ? qty : "";
        }
        row["Delivery Address"] = order.deliveryAddress || "";
        row["Status"] = order.status;
        rows.push(row);
      }

      const totalsRow: any = { "Customer": "TOTAL" };
      for (const name of allProductNames) {
        let total = 0;
        for (const order of ordersWithItems) {
          total += order.items.filter(i => i.productName === name).reduce((s, i) => s + i.quantity, 0);
        }
        totalsRow[name] = total;
      }
      totalsRow["Delivery Address"] = "";
      totalsRow["Status"] = "";
      rows.push(totalsRow);

      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.json_to_sheet(rows);

      const cols = ["Customer", ...allProductNames, "Delivery Address", "Status"];
      ws["!cols"] = cols.map(c => ({ wch: Math.max(c.length, 12) }));

      XLSX.utils.book_append_sheet(wb, ws, "Orders");
      const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

      const dateLabel = from ? `${from.toISOString().split("T")[0]}` : "all";
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="orders_${dateLabel}.xlsx"`);
      res.send(buf);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/orders/labels", async (req, res) => {
    try {
      const from = req.query.from ? new Date(req.query.from as string) : undefined;
      const to = req.query.to ? new Date(req.query.to as string) : undefined;
      const tuesdayParam = req.query.tuesday as string | undefined;
      const xmasMode = req.query.mode === "xmas";
      const allProductsForLabels = await storage.getProducts();
      const byId = new Map(allProductsForLabels.map(p=>[p.id,p]));
      const byName = new Map(allProductsForLabels.map(p=>[p.name.trim().toLowerCase(),p]));
      const christmasItem = (item: { productId?: number | null; productName: string }) => {
        const product = (item.productId ? byId.get(item.productId) : undefined) || byName.get(item.productName.trim().toLowerCase());
        return /(^|\W)(xmas|christmas)(\W|$)/i.test(product?.category || "");
      };
      const ordersList = await storage.getOrders(from, to);
      let filteredOrders = ordersList;
      if (xmasMode) {
        filteredOrders = ordersList;
      } else if (tuesdayParam === "true") {
        filteredOrders = ordersList.filter(o => o.isTuesday);
      } else if (tuesdayParam === "false") {
        filteredOrders = ordersList.filter(o => !o.isTuesday);
      }
      const isXmasFor = christmasMatcher(allProductsForLabels);
      const ordersWithItems = await Promise.all(
        filteredOrders.map(async (order) => {
          const items = await storage.getOrderItems(order.id);
          return { ...order, items: xmasMode ? items.filter(isXmasFor(items)) : items.filter(i => !christmasItem(i)) };
        })
      );
      if (!xmasMode) applyAddDeliveryUpgrades(ordersWithItems);

      // Optional: only deliveries or only collections, and a route order
      // (comma-separated order ids) so delivery labels come out stop by stop.
      const fulfilmentParam = req.query.fulfilment === "delivery" || req.query.fulfilment === "collection" ? req.query.fulfilment : null;
      const stopNumber = new Map<number, number>();
      String(req.query.sequence || "").split(",").slice(0, 1000).forEach((v, i) => {
        const id = Number.parseInt(v, 10);
        if (Number.isInteger(id) && id > 0 && !stopNumber.has(id)) stopNumber.set(id, i + 1);
      });

      const subscriptionItemRe = /\bmeal\s+subscription\b/i;
      const isAddDeliveryOnlyLabel = (items: { productName: string }[]) =>
        items.length > 0 && items.every(i => i.productName.toLowerCase().includes("add delivery"));
      // Print labels for all orders that are not subscription parent orders and not
      // standalone "Add Delivery" charge orders (collection orders get a label too)
      const labelOrders = ordersWithItems.filter(o =>
        o.items.length > 0 && !["cancelled","refunded","failed","trash"].includes((o.status||"").toLowerCase()) &&
        !o.items.some(i => subscriptionItemRe.test(i.productName)) &&
        !isAddDeliveryOnlyLabel(o.items) &&
        (!fulfilmentParam || (fulfilmentParam === "delivery") === (o.fulfillmentType === "delivery"))
      );
      if (stopNumber.size > 0 || xmasMode) {
        // Deliveries in stop order (unrouted ones after), then collections A–Z.
        const rank = (o: typeof labelOrders[number]) => o.fulfillmentType === "delivery" ? (stopNumber.get(o.id) ?? 100000) : 200000;
        labelOrders.sort((a, b) => rank(a) - rank(b) || a.customerName.localeCompare(b.customerName));
      }

      // Exact Avery L7163 measurements
      const MM = 2.83465; // 1 mm in PDF points
      const labelW  = 99.1  * MM;
      const labelH  = 38.1  * MM;
      const cols    = 2;
      const rows    = 7;
      const marginL = 4.65  * MM;   // left margin
      const marginT = 15.15 * MM;   // top margin
      const hGap    = 2.5   * MM;   // horizontal gap between columns
      const vGap    = 0;            // vertical gap between rows
      const padX    = 4.0   * MM;   // extra safety inset from physical label edges
      const innerW  = labelW - padX * 2;

      const doc = new PDFDocument({ size: "A4", margin: 0, autoFirstPage: false });
      const chunks: Buffer[] = [];
      doc.on("data", (chunk: Buffer) => chunks.push(chunk));

      const pdfReady = new Promise<Buffer>((resolve) => {
        doc.on("end", () => resolve(Buffer.concat(chunks)));
      });

      let labelIndex = 0;
      for (const order of labelOrders) {
        if (labelIndex % (cols * rows) === 0) {
          doc.addPage();
        }
        const posInPage = labelIndex % (cols * rows);
        const col = posInPage % cols;
        const row = Math.floor(posInPage / cols);
        const labelX = marginL + col * (labelW + hGap);
        const labelY = marginT + row * (labelH + vGap);

        // Keep ink well inside the physical sticker. Printers may drift 1-2 mm
        // even when the Avery L7163 PDF is printed at 100% / Actual Size.
        doc.save();
        doc.rect(labelX + 1.5 * MM, labelY + 1.5 * MM,
          labelW - 3 * MM, labelH - 3 * MM).clip();

        // Very subtle Simple Kitchen watermark for bag labels. Keep this behind
        // all operational text so customer/order information remains dominant.
        doc.save();
        doc
          .font("Helvetica-Bold")
          .fontSize(44)
          .fillColor("#3f5034")
          .fillOpacity(0.055)
          .text("SK", labelX, labelY + labelH / 2 - 24, {
            width: labelW,
            align: "center",
            lineBreak: false,
            characterSpacing: 1.5,
          });
        doc.restore();

        const isDelivery = order.fulfillmentType === "delivery";
        const stop = isDelivery ? stopNumber.get(order.id) : undefined;
        const tag = `[ ${xmasMode ? "XMAS " : ""}${isDelivery ? "DELIVERY" : "COLLECTION"}${stop ? ` · STOP ${stop}` : ""} ]`;

        // Build item summary text
        const itemSummary: Record<string, number> = {};
        for (const item of order.items) {
          if (item.productName.toLowerCase().includes("add delivery")) continue;
          itemSummary[item.productName] = (itemSummary[item.productName] || 0) + item.quantity;
        }
        const summaryText = Object.entries(itemSummary).map(([n, q]) => `${q}× ${n.replace(/slow cooked /gi,"").replace(/homemade /gi,"").replace(/with /gi,"w/")}`).join(" · ");
        const typeCounts = { Meals: 0, Oats: 0, Snacks: 0, Soup: 0 };
        for (const item of order.items) {
          const name = item.productName.toLowerCase();
          const product = (item.productId ? byId.get(item.productId) : undefined) || byName.get(name.trim());
          const category = (product?.category || "").toLowerCase();
          if (/add\s+delivery|meal\s+subscription|gift\s*card/i.test(name)) continue;
          // Product category takes priority: snack names are not reliably descriptive.
          if (/snack|bar|treat/i.test(category) || /snack|protein\s*(bar|ball)|brownie|cookie|flapjack|chocolate.*bar|gold\s*bar/i.test(name)) typeCounts.Snacks += item.quantity;
          else if (/oat|porridge|overnight/i.test(category+" "+name)) typeCounts.Oats += item.quantity;
          else if (/soup/i.test(category+" "+name)) typeCounts.Soup += item.quantity;
          else typeCounts.Meals += item.quantity;
        }
        const activeTypes = Object.entries(typeCounts).filter(([,count]) => count > 0);
        // Christmas lines are sides and bundles, not meals: count them as items.
        const xmasCount = order.items.reduce((n, i) => /add\s+delivery/i.test(i.productName) ? n : n + i.quantity, 0);
        const categorySummary = xmasMode
          ? `${xmasCount} Christmas item${xmasCount === 1 ? "" : "s"}`
          : activeTypes.map(([name,count]) => `${count} ${name.toLowerCase()}`).join(" | ");
        const totalsText = categorySummary;
        const noteText = (order.customerDeliveryInstructions || order.notes || "").trim();

        // Lay out every element in the SAME measured, padded label rectangle.
        // The previous implementation measured heights but started at a fixed
        // top offset, then relied on doc.y; long product lists consequently sat
        // on cut lines despite ample blank space underneath.
        const printedName = String(order.customerName || "") + "  #" + String(order.wooId || order.id);
        const addrText = (order.deliveryAddress || "").trim();
        const safeTop = labelY + 3.2 * MM;
        const safeBottom = labelY + labelH - 3.2 * MM;
        const safeHeight = safeBottom - safeTop;
        const GAP = 1.4; // PDF points, only inserted between present sections

        type LabelPart = {
          key: string;
          text: string;
          font: string;
          size: number;
          minSize: number;
          color: string;
          measured: number;
          drawHeight: number;
        };
        const parts: LabelPart[] = [
          { key: "name", text: printedName, font: "Helvetica-Bold", size: 9.4, minSize: 8.0, color: "#171717", measured: 0, drawHeight: 0 },
          { key: "tag", text: tag, font: "Helvetica-Bold", size: 7.3, minSize: 6.4, color: "#171717", measured: 0, drawHeight: 0 },
          { key: "counts", text: totalsText, font: "Helvetica-Bold", size: 6.8, minSize: 5.6, color: "#171717", measured: 0, drawHeight: 0 },
          { key: "address", text: addrText, font: "Helvetica", size: 6.5, minSize: 5.2, color: "#222222", measured: 0, drawHeight: 0 },
          { key: "items", text: summaryText, font: "Helvetica", size: 6.2, minSize: 4.7, color: "#202020", measured: 0, drawHeight: 0 },
          { key: "notes", text: noteText, font: "Helvetica-Oblique", size: 5.6, minSize: 4.7, color: "#aa2222", measured: 0, drawHeight: 0 },
        ].filter(p => p.text.length > 0);

        const measure = () => {
          let height = 0;
          for (const [index, part] of parts.entries()) {
            doc.font(part.font).fontSize(part.size);
            part.measured = doc.heightOfString(part.text, {
              width: innerW, align: "center", lineGap: 0,
            });
            part.drawHeight = part.measured;
            height += part.measured + (index === 0 ? 0 : GAP);
          }
          return height;
        };
        let totalHeight = measure();

        // Fit the full wrapped product description rather than squashing it
        // into one line. Only shrink text when it genuinely needs more space.
        const shrinkOrder = ["items", "address", "notes", "counts", "name", "tag"];
        for (const key of shrinkOrder) {
          const part = parts.find(p => p.key === key);
          if (!part) continue;
          while (totalHeight > safeHeight && part.size > part.minSize + 0.01) {
            part.size = Math.max(part.minSize, part.size - 0.2);
            totalHeight = measure();
          }
        }

        // Exceptional orders may exceed one sticker even at the smallest
        // readable font. In that case cap a section before it crosses the edge;
        // PDFKit visibly ellipsizes it rather than printing on the next label.
        let overflow = Math.max(0, totalHeight - safeHeight);
        if (overflow > 0) {
          for (const key of ["items", "address", "notes", "counts", "name"]) {
            const part = parts.find(p => p.key === key);
            if (!part || overflow <= 0) continue;
            const minimumVisible = part.key === "items" ? 10 : 7;
            const cut = Math.min(overflow, Math.max(0, part.drawHeight - minimumVisible));
            part.drawHeight -= cut;
            overflow -= cut;
          }
        }

        const visibleHeight = parts.reduce((h, p, index) =>
          h + p.drawHeight + (index === 0 ? 0 : GAP), 0);
        // A normal label is vertically centred, leaving comfortable clearance
        // from both the previous and following row's die-cut lines.
        let textY = safeTop + Math.max(0, (safeHeight - visibleHeight) / 2);
        const cx = labelX + padX;
        for (const [index, part] of parts.entries()) {
          if (index > 0) textY += GAP;
          const remaining = safeBottom - textY;
          const h = Math.min(part.drawHeight, remaining);
          if (h < 4) break;
          doc.font(part.font).fontSize(part.size).fillColor(part.color);
          doc.text(part.text, cx, textY, {
            width: innerW,
            height: h,
            align: "center",
            lineGap: 0,
            ellipsis: true,
          });
          // Do not use doc.y: PDFKit's cursor is affected by text clipping,
          // and let it drift between rows on dense orders.
          textY += h;
        }
        doc.fillColor("black");

        doc.restore();
        labelIndex++;
      }

      doc.end();
      const pdfBuf = await pdfReady;

      const dateLabel = from ? `${from.toISOString().split("T")[0]}` : "all";
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${xmasMode ? "xmas" : tuesdayParam === "true" ? "tuesday" : "saturday"}_labels_${dateLabel}.pdf"`);
      res.send(pdfBuf);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/settings/logo", upload.single("logo"), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "No file uploaded" });
      }
      const base64 = `data:${req.file.mimetype};base64,${req.file.buffer.toString("base64")}`;
      await storage.setSetting("logo", base64);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/settings/logo", async (_req, res) => {
    try {
      const logo = await storage.getSetting("logo");
      if (!logo) {
        return res.status(404).json({ message: "No logo set" });
      }
      res.json({ logo });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/settings/logo", async (_req, res) => {
    try {
      await storage.setSetting("logo", "");
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/subscription-invites/send", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ message: "Not authenticated" });
    try {
      const mail = await getSubscriptionMailContext();
      if (!mail) return res.status(503).json({ message: "SMTP not configured" });
      const overrideEmail = typeof req.body?.overrideEmail === "string" ? req.body.overrideEmail.trim() : "";
      const week = getWeekRange(0);
      const existing = await storage.getSubscriptionInvites(week.from, week.to);
      const byOrder = new Map(existing.filter(i => i.orderId != null).map(i => [
        i.orderId + "-" + (i.isDual ? "dual" : String(i.isTuesday)), i,
      ] as const));
      const handled = new Set<number>();
      const counts = { sent: 0, skipped: 0, failed: 0, tested: 0, total: 0 };
      const errors: string[] = [];
      const send = async (invite: any, dayLabel: string) => {
        handled.add(invite.id);
        counts.total++;
        // Bulk sending must NEVER automatically resend legacy invitations.
        if (invite.inviteEmailLegacy || invite.status !== "pending") {
          counts.skipped++;
          return;
        }
        const result = await sendTrackedSubscriptionInvite(invite, mail, { dayLabel, overrideEmail });
        if (result === "sent") {
          if (overrideEmail) counts.tested++; else counts.sent++;
        } else if (result === "skipped") counts.skipped++;
        else { counts.failed++; errors.push("Could not email " + invite.customerName); }
      };
      const orders = await storage.getOrders(week.from, week.to);
      const withItems = await Promise.all(orders.map(async o => ({
        ...o, items: await storage.getOrderItems(o.id),
      })));
      for (const order of withItems.filter(o => o.items.some(i => isSubscriptionProductName(i.productName)))) {
        for (const slot of getSubscriptionSlots(order)) {
          const key = order.id + "-" + (slot.isDual ? "dual" : String(slot.isTuesday));
          let invite = byOrder.get(key);
          if (!invite) {
            const past = await storage.getCustomerDeliveryAddress(order.customerEmail || "", order.customerName);
            invite = await storage.createSubscriptionInvite({
              orderId: order.id, customerEmail: order.customerEmail || "",
              customerName: order.customerName, token: crypto.randomBytes(32).toString("hex"),
              subscriptionQuantity: slot.qty, status: "pending",
              weekFrom: getSubscriptionWeekFrom(week.from), weekTo: week.to,
              deliveryAddress: order.deliveryAddress || past?.deliveryAddress || null,
              fulfillmentType: order.fulfillmentType || past?.fulfillmentType || "delivery",
              isTuesday: slot.isTuesday, isDual: slot.isDual,
            } as any);
            byOrder.set(key, invite);
          }
          await send(invite, slot.isDual ? " (Sat + Tue)" : (slot.isTuesday ? " (Tuesday)" : " (Saturday)"));
        }
      }
      // Registered subscribers may exist without a matching Woo renewal.
      for (const invite of await storage.getSubscriptionInvites(week.from, week.to)) {
        if (handled.has(invite.id) || invite.orderId != null) continue;
        await send(invite, invite.isDual ? " (Sat + Tue)" : (invite.isTuesday ? " (Tuesday)" : " (Saturday)"));
      }
      res.json({ ...counts, errors, overrideTest: !!overrideEmail });
    } catch (error: any) {
      res.status(500).json({ message: String(error?.message || error) });
    }
  });

  // WooCommerce signs the raw JSON payload with HMAC-SHA256 and sends the
  // base64 digest in X-WC-Webhook-Signature. Configure order.created and
  // order.updated webhooks to POST here using the same WC_WEBHOOK_SECRET.
  // Debounce webhook bursts; the existing importer performs full order/item reconciliation.
  let webhookSyncTimer: ReturnType<typeof setTimeout> | null = null;
  function queueWebhookSync() {
    if (webhookSyncTimer) clearTimeout(webhookSyncTimer);
    webhookSyncTimer = setTimeout(async () => {
      webhookSyncTimer = null;
      if (syncInProgress) {
        webhookSyncTimer = setTimeout(queueWebhookSync, 2000);
        return;
      }
      try { await performSync(); }
      catch (error: any) { log("Webhook-triggered sync failed: " + error.message, "sync"); }
    }, 1200);
  }

  app.post("/api/webhooks/woocommerce", async (req, res) => {
    const webhookSecret = process.env.WC_WEBHOOK_SECRET;
    const isProduction = process.env.NODE_ENV === "production";
    const rawBody = (req as any).rawBody as Buffer | undefined;
    const signatureHeader = req.headers["x-wc-webhook-signature"];
    const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;

    if (!webhookSecret && isProduction) {
      log("Woo webhook rejected: WC_WEBHOOK_SECRET not configured in production", "sync");
      return res.status(400).json({ message: "Webhook secret not configured" });
    }
    if (webhookSecret && !isValidWooWebhookSignature(rawBody, signature)) {
      log("Woo webhook signature verification failed", "sync");
      return res.status(401).json({ message: "Invalid webhook signature" });
    }

    const topicHeader = req.headers["x-wc-webhook-topic"];
    const topic = (Array.isArray(topicHeader) ? topicHeader[0] : topicHeader || "").toLowerCase();
    if (topic && !["order.created", "order.updated", "order.deleted"].includes(topic)) {
      return res.json({ received: true, ignored: true, topic });
    }

    const wooOrder = req.body;
    const wooId = Number(wooOrder?.id);
    if (!Number.isInteger(wooId) || wooId <= 0) {
      // WooCommerce sends a signed ping when a webhook is first activated.
      return res.json({ received: true, ping: true });
    }

    try {
      const existing = await storage.getOrderByWooId(wooId);
      // A signed webhook updates local status immediately, even if the full
      // product/order import is still waiting to run.
      if (existing) {
        const updates: Record<string, any> = {};
        const status = String(wooOrder?.status || "").toLowerCase();
        if (["processing","completed","on-hold","refunded","cancelled","pending","failed","trash"].includes(status)) {
          updates.status = status;
        }
        const note = getWooOrderNote(wooOrder);
        if (note) updates.notes = note;
        if (Object.keys(updates).length) await storage.updateOrder(existing.id, updates);
      }
      // Queue an immediate import for new orders and edited items; retain periodic
      // polling as a fallback if WooCommerce cannot deliver the webhook.
      queueWebhookSync();
      return res.json({ received: true, updated: !!existing, queuedSync: true });
    } catch (error: any) {
      log(`Woo webhook update failed for order ${wooId}: ${error.message}`, "sync");
      return res.status(500).json({ message: "Webhook update failed" });
    }
  });

  // ─── Stripe webhook: advance nextPaymentDueAt on confirmed subscriber payment ─
  // The global express.json() middleware captures req.rawBody via its verify callback,
  // so we use that Buffer for Stripe signature verification without needing express.raw().
  // Configure your Stripe dashboard to send checkout.session.completed events to:
  //   POST /api/webhooks/stripe
  // Set STRIPE_SUBSCRIBER_WEBHOOK_SECRET in your environment secrets.
  app.post("/api/webhooks/stripe", async (req, res) => {
    const webhookSecret = process.env.STRIPE_SUBSCRIBER_WEBHOOK_SECRET;
    const isProduction = process.env.NODE_ENV === "production";

    // In production, always require a configured webhook secret
    if (!webhookSecret && isProduction) {
      log("Stripe webhook rejected: STRIPE_SUBSCRIBER_WEBHOOK_SECRET not configured in production", "sync");
      return res.status(400).json({ message: "Webhook secret not configured" });
    }

    let event: any;
    const rawBody = (req as any).rawBody as Buffer | undefined;

    if (webhookSecret) {
      const sig = req.headers["stripe-signature"] as string;
      if (!sig || !rawBody) {
        return res.status(400).json({ message: "Missing stripe-signature header or raw body" });
      }
      try {
        const stripeKey = await getActiveStripeSecretKey();
        if (!stripeKey) return res.status(400).json({ message: "No Stripe key configured" });
        const stripe = await getUncachableStripeClient(stripeKey);
        event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);
      } catch (err: any) {
        log(`Stripe webhook signature verification failed: ${err.message}`, "sync");
        return res.status(400).json({ message: `Webhook error: ${err.message}` });
      }
    } else {
      // No secret — accept unsigned payload in development only
      event = req.body;
    }

    if (event.type === "checkout.session.completed") {
      const session = event.data.object as any;
      const subscriberId = session.metadata?.subscriberId;
      if (subscriberId) {
        try {
          const sub = await storage.getSubscriberById(parseInt(subscriberId, 10));
          if (sub) {
            const paidAt = new Date(session.created * 1000);
            const nextDue = new Date(paidAt);
            nextDue.setDate(nextDue.getDate() + sub.paymentIntervalWeeks * 7);
            await storage.updateSubscriber(sub.id, { nextPaymentDueAt: nextDue });
            log(`Subscriber payment confirmed for ${sub.customerName} — nextPaymentDueAt set to ${nextDue.toISOString()}`, "sync");
          }
        } catch (err: any) {
          log(`Subscriber webhook update failed: ${err.message}`, "sync");
        }
      }
    }

    res.json({ received: true });
  });

  // ─── Subscribers CRUD ────────────────────────────────────────────────────
  app.get("/api/subscribers", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ message: "Not authenticated" });
    try {
      const activeOnly = req.query.activeOnly === "true";
      const subs = await storage.getSubscribers(activeOnly);
      res.json(subs);
    } catch (err: any) { res.status(500).json({ message: err.message }); }
  });

  app.post("/api/subscribers", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ message: "Not authenticated" });
    try {
      const { customerName, customerEmail, deliveryDay, quantity, paymentIntervalWeeks, notes } = req.body;
      if (!customerName?.trim() || !customerEmail?.trim() || !deliveryDay || !quantity) {
        return res.status(400).json({ message: "customerName, customerEmail, deliveryDay and quantity are required" });
      }
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(String(customerEmail).trim())) {
        return res.status(400).json({ message: "customerEmail is not a valid email address" });
      }
      if (!["sat", "tue", "dual"].includes(deliveryDay)) {
        return res.status(400).json({ message: "deliveryDay must be sat, tue or dual" });
      }
      const qty = Number(quantity);
      if (!Number.isInteger(qty) || qty < 1) {
        return res.status(400).json({ message: "quantity must be a positive integer" });
      }
      const interval = Number(paymentIntervalWeeks ?? 1);
      if (![1, 2, 4].includes(interval) || !Number.isInteger(interval)) {
        return res.status(400).json({ message: "paymentIntervalWeeks must be 1, 2 or 4" });
      }
      const sub = await storage.createSubscriber({
        customerName: customerName.trim(),
        customerEmail: String(customerEmail).trim().toLowerCase(),
        deliveryDay,
        quantity: qty,
        paymentIntervalWeeks: interval,
        active: true,
        notes: notes?.trim() || null,
        lastPaymentSentAt: null,
        nextPaymentDueAt: null,
      });
      res.json(sub);
    } catch (err: any) { res.status(500).json({ message: err.message }); }
  });

  app.patch("/api/subscribers/:id", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ message: "Not authenticated" });
    try {
      const id = parseInt(req.params.id);
      const allowed = ["customerName", "customerEmail", "deliveryDay", "quantity", "paymentIntervalWeeks", "active", "notes", "nextPaymentDueAt"];
      const patch: Record<string, any> = {};
      for (const key of allowed) {
        if (req.body[key] !== undefined) patch[key] = req.body[key];
      }
      if (patch.deliveryDay && !["sat", "tue", "dual"].includes(patch.deliveryDay)) {
        return res.status(400).json({ message: "deliveryDay must be sat, tue or dual" });
      }
      if (patch.customerEmail !== undefined) {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(String(patch.customerEmail).trim())) {
          return res.status(400).json({ message: "customerEmail is not a valid email address" });
        }
        patch.customerEmail = String(patch.customerEmail).trim().toLowerCase();
      }
      if (patch.quantity !== undefined) {
        const qty = Number(patch.quantity);
        if (!Number.isInteger(qty) || qty < 1) return res.status(400).json({ message: "quantity must be a positive integer" });
        patch.quantity = qty;
      }
      if (patch.paymentIntervalWeeks !== undefined) {
        const interval = Number(patch.paymentIntervalWeeks);
        if (![1, 2, 4].includes(interval) || !Number.isInteger(interval)) return res.status(400).json({ message: "paymentIntervalWeeks must be 1, 2 or 4" });
        patch.paymentIntervalWeeks = interval;
      }
      const updated = await storage.updateSubscriber(id, patch);
      if (!updated) return res.status(404).json({ message: "Subscriber not found" });
      res.json(updated);
    } catch (err: any) { res.status(500).json({ message: err.message }); }
  });

  app.delete("/api/subscribers/:id", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ message: "Not authenticated" });
    try {
      await storage.deleteSubscriber(parseInt(req.params.id));
      res.json({ success: true });
    } catch (err: any) { res.status(500).json({ message: err.message }); }
  });

  // Manual trigger: send a payment link now for a specific subscriber
  app.post("/api/subscribers/:id/send-payment-link", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ message: "Not authenticated" });
    try {
      const sub = await storage.getSubscriberById(parseInt(req.params.id));
      if (!sub) return res.status(404).json({ message: "Subscriber not found" });

      const stripeKey = await getActiveStripeSecretKey();
      if (!stripeKey) return res.status(400).json({ message: "No Stripe API key configured" });

      const stripe = await getUncachableStripeClient(stripeKey);
      const baseUrl = await getPortalBaseUrl();
      const mealsPence = sub.quantity * 775 * sub.paymentIntervalWeeks;
      const deliveryFeePence = sub.deliveryFeePence ?? 0;
      const amountPence = mealsPence + deliveryFeePence;
      const weeksLabel = sub.paymentIntervalWeeks === 1 ? "1 week" : `${sub.paymentIntervalWeeks} weeks`;

      const now = new Date();
      // Idempotency key: subscriber + current date so repeated manual triggers
      // within the same day reuse the same Stripe session rather than creating extras.
      const dayKey = now.toISOString().slice(0, 10);
      const idempotencyKey = `sub-manual-payment-${sub.id}-${dayKey}`;

      const lineItems: any[] = [{
        price_data: {
          currency: "gbp",
          unit_amount: 775 * sub.paymentIntervalWeeks,
          product_data: { name: `Meal subscription – ${sub.quantity} meals × ${weeksLabel}` },
        },
        quantity: sub.quantity,
      }];
      if (deliveryFeePence > 0) {
        lineItems.push({
          price_data: {
            currency: "gbp",
            unit_amount: deliveryFeePence,
            product_data: { name: "Delivery" },
          },
          quantity: 1,
        });
      }

      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: lineItems,
        mode: "payment",
        customer_email: sub.customerEmail,
        success_url: `${baseUrl}/`,
        cancel_url: `${baseUrl}/`,
        metadata: { subscriberId: String(sub.id), customerName: sub.customerName },
      }, { idempotencyKey });

      // Only record that a link was sent. nextPaymentDueAt is advanced by the
      // Stripe webhook (checkout.session.completed) once payment is confirmed.
      await storage.updateSubscriber(sub.id, { lastPaymentSentAt: now });

      const transporter = await getSmtpTransporter();
      const fromEmail = await getSmtpFromEmail();
      if (transporter && fromEmail) {
        const firstName = sub.customerName.split(" ")[0];
        const amountGbp = `£${(amountPence / 100).toFixed(2)}`;
        await transporter.sendMail({
          from: fromEmail,
          to: sub.customerEmail,
          subject: `Your subscription payment – ${amountGbp} for ${weeksLabel}`,
          html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;">
            <h2 style="color:#059669;">Hi ${firstName},</h2>
            <p>Your subscription payment of <strong>${amountGbp}</strong> is now due (${sub.quantity} meals × ${weeksLabel}).</p>
            <a href="${session.url}" style="display:inline-block;background:#059669;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold;margin:12px 0;">Pay ${amountGbp}</a>
            <p style="color:#6b7280;font-size:13px;margin-top:24px;">If you have any questions, please reply to this email.</p>
          </div>`,
        });
      }

      res.json({ success: true, to: sub.customerEmail, amountPence, checkoutUrl: session.url });
    } catch (err: any) { res.status(500).json({ message: err.message }); }
  });

  app.get("/api/subscription-invites", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ message: "Not authenticated" });
    try {
      const weekOffset = req.query.weekOffset === undefined ? undefined : Number(req.query.weekOffset);
      if (weekOffset !== undefined && (!Number.isInteger(weekOffset) || weekOffset < -52 || weekOffset > 0)) {
        return res.status(400).json({ message: "Invalid week offset" });
      }
      const selectedWeek = weekOffset !== undefined ? getWeekRange(weekOffset) : null;
      const from = selectedWeek?.from ?? (req.query.from ? new Date(req.query.from as string) : undefined);
      const to = selectedWeek?.to ?? (req.query.to ? new Date(req.query.to as string) : undefined);

      const week = getWeekRange(0);
      // Only reconcile when viewing current week. Historical navigation is read-only.
      if (weekOffset === undefined || weekOffset === 0) {
      // Auto-create invite records (no email) for any subscription orders this week
      // that don't have an invite yet, so admin can manage them immediately.
      const weekOrders = await storage.getOrders(week.from, week.to);
      const weekOrdersWithItems = await Promise.all(
        weekOrders.map(async (o) => ({ ...o, items: await storage.getOrderItems(o.id) }))
      );
      const subOrders = weekOrdersWithItems.filter(o =>
        o.items.some(i => isSubscriptionProductName(i.productName))
      );
      const existingThisWeek = await storage.getSubscriptionInvites(week.from, week.to);
      const existingKeys = new Set(existingThisWeek.map(i =>
        (i as any).isDual ? `${i.orderId}-dual` : `${i.orderId}-${i.isTuesday}`
      ));
      for (const order of subOrders) {
        const slots = getSubscriptionSlots(order);
        for (const slot of slots) {
          const key = slot.isDual ? `${order.id}-dual` : `${order.id}-${slot.isTuesday}`;
          if (existingKeys.has(key)) continue;
          const token = crypto.randomBytes(32).toString("hex");
          let inviteAddress = order.deliveryAddress || null;
          let inviteFulfillment = order.fulfillmentType || "delivery";
          if (!inviteAddress && order.customerEmail) {
            const pastAddr = await storage.getCustomerDeliveryAddress(order.customerEmail, order.customerName);
            if (pastAddr?.deliveryAddress) { inviteAddress = pastAddr.deliveryAddress; inviteFulfillment = pastAddr.fulfillmentType || "delivery"; }
          }
          await storage.createSubscriptionInvite({
            orderId: order.id,
            customerEmail: order.customerEmail || "",
            customerName: order.customerName,
            token,
            subscriptionQuantity: slot.qty,
            status: "pending",
            weekFrom: getSubscriptionWeekFrom(week.from),
            weekTo: week.to,
            deliveryAddress: inviteAddress,
            fulfillmentType: inviteFulfillment,
            isTuesday: slot.isTuesday,
            isDual: slot.isDual,
          } as any);
          existingKeys.add(key);
        }
      }

      // Registered subscribers do not always generate Woo orders every week.
      // Show them as pending; this GET does not email or charge customers.
      const subs = await storage.getSubscribers(true);
      const present = await storage.getSubscriptionInvites(week.from, week.to);
      const presentIds = new Set(present.map(i => i.subscriberId).filter((id): id is number => id != null));
      const presentEmails = new Set(present.map(i => i.customerEmail.trim().toLowerCase()));
      for (const sub of subs) {
        const email = sub.customerEmail.trim().toLowerCase();
        if (presentIds.has(sub.id) || presentEmails.has(email)) continue;
        const addr = await storage.getCustomerDeliveryAddress(sub.customerEmail, sub.customerName);
        try {
          await storage.createSubscriptionInvite({
            orderId: null, subscriberId: sub.id,
            customerEmail: sub.customerEmail, customerName: sub.customerName,
            token: crypto.randomBytes(32).toString("hex"),
            subscriptionQuantity: sub.quantity, status: "pending",
            weekFrom: getSubscriptionWeekFrom(week.from), weekTo: week.to,
            deliveryAddress: addr?.deliveryAddress || null,
            fulfillmentType: addr?.fulfillmentType || "delivery",
            isTuesday: sub.deliveryDay === "tue", isDual: sub.deliveryDay === "dual",
            includedOats: sub.includedOats, includedSweetTreats: sub.includedSweetTreats,
          } as any);
        } catch (err: any) {
          if (err?.code !== "23505") throw err;
        }
        presentIds.add(sub.id);
        presentEmails.add(email);
      }
      }

      const invites = await storage.getSubscriptionInvites(from, to);
      const allProducts = await storage.getProducts();
      const productPriceByName = new Map<string, number>();
      for (const p of allProducts) {
        const price = parseFloat(p.price || "0");
        productPriceByName.set(p.name.toLowerCase(), price);
      }
      const STANDARD_PRICE = 7.75;
      const result = await Promise.all(
        invites.map(async (invite) => {
          const selections = await storage.getSubscriptionSelections(invite.id);
          let computedAddonAmountPence = 0;
          for (const sel of selections) {
            const price = productPriceByName.get(sel.productName.toLowerCase());
            if (price !== undefined && price !== STANDARD_PRICE) {
              computedAddonAmountPence += Math.round(price * 100) * sel.quantity;
            }
          }
          // Flag if the customer chose meals but the manual order was deleted
          let orderMissing = false;
          if (invite.selectionsOrderId) {
            const existingOrder = await storage.getOrder(invite.selectionsOrderId);
            orderMissing = !existingOrder;
          }
          return { ...invite, selections, computedAddonAmountPence, orderMissing };
        })
      );
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/subscribe/:token", async (req, res) => {
    try {
      const invite = await resolveInviteForSelection(req.params.token);
      if (!invite) {
        return res.status(404).json({ message: "Invitation not found or expired" });
      }

      // Use the invite's weekFrom to determine which week's products to show —
      // so a late click never shows the next week's menu.
      const inviteWeekDate = invite.weekFrom ? new Date(invite.weekFrom) : undefined;
      const { weekNumber, categoryName } = await getInviteWeekInfo(invite);
      const weekProducts = await getStrictSubscriptionWeekProducts(categoryName);

      let availableMeals: Array<{ name: string; popularity: number }>;
      let availableExtras: Array<{ name: string; popularity: number }>;

      const SKIP_PAT = /subscription|add\s+delivery/i;
      const OAT_PAT = /oat/i;
      const SOUP_PAT = /soup/i;
      const MEAL_PRICE = 7.75;
      const SPECIAL_PRICE = 9.75;

      const productPool = weekProducts;

      // Helper to check product type — specials are identified by price (£9.75), not name
      const isSpecial = (p: { name: string; price?: string | null }) =>
        Math.abs(parseFloat(p.price || "0") - SPECIAL_PRICE) < 0.01 && !OAT_PAT.test(p.name) && !SOUP_PAT.test(p.name);
      const isOatOrSoup = (name: string) => OAT_PAT.test(name) || SOUP_PAT.test(name);
      const isRegularMeal = (p: { name: string; price?: string | null }) =>
        Math.abs(parseFloat(p.price || "0") - MEAL_PRICE) < 0.01;

      const isDual = (invite as any).isDual === true;
      const isTuesday = invite.isTuesday === true;

      // --- Saturday product lists ---
      // Meals: regular £7.75 meals + specials (specials count toward meal quota; price shown is actual)
      const satAvailableMeals = productPool
        .filter(p => !SKIP_PAT.test(p.name))
        .filter(p => isRegularMeal(p) || isSpecial(p))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(p => ({ name: p.name, popularity: 0, price: p.price || "7.75" }));
      // Extras: oats + soups (always add-ons, never count as meals) + any other non-standard non-special items
      const satAvailableExtras = productPool
        .filter(p => !SKIP_PAT.test(p.name) && !isSpecial(p))
        .filter(p => { const pr = parseFloat(p.price || "0"); return pr > 0 && Math.abs(pr - MEAL_PRICE) >= 0.01; })
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(p => ({ name: p.name, popularity: 0, price: p.price || "0" }));

      // --- Tuesday product lists ---
      // Meals: regular £7.75 only (no specials on Tuesdays)
      const tueAvailableMeals = productPool
        .filter(p => !SKIP_PAT.test(p.name) && !isSpecial(p) && !isOatOrSoup(p.name))
        .filter(p => isRegularMeal(p))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(p => ({ name: p.name, popularity: 0, price: p.price || "7.75" }));
      // Extras: oats and soups ONLY
      const tueAvailableExtras = productPool
        .filter(p => !SKIP_PAT.test(p.name) && isOatOrSoup(p.name))
        .filter(p => { const pr = parseFloat(p.price || "0"); return pr > 0 && Math.abs(pr - MEAL_PRICE) >= 0.01; })
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(p => ({ name: p.name, popularity: 0, price: p.price || "0" }));

      // For single-day invites, use the appropriate day's lists
      availableMeals = isTuesday ? tueAvailableMeals : satAvailableMeals;
      availableExtras = isTuesday ? tueAvailableExtras : satAvailableExtras;

      const existingSelections = await storage.getSubscriptionSelections(invite.id);

      res.json({
        customerName: invite.customerName,
        subscriptionQuantity: invite.subscriptionQuantity,
        status: invite.status,
        addonPaid: invite.addonPaid,
        addonAmountPence: invite.addonAmountPence,
        isTuesday: invite.isTuesday,
        isDual,
        weekNumber,
        categoryName,
        availableMeals,
        availableExtras,
        satAvailableMeals,
        satAvailableExtras,
        tueAvailableMeals,
        tueAvailableExtras,
        selections: existingSelections,
        satSelections: isDual ? existingSelections.filter((s: any) => (s.deliveryDay || 'sat') === 'sat') : existingSelections,
        tueSelections: isDual ? existingSelections.filter((s: any) => s.deliveryDay === 'tue') : [],
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/subscribe/:token", async (req, res) => {
    try {
      const invite = await resolveInviteForSelection(req.params.token);
      if (!invite) {
        return res.status(404).json({ message: "Invitation not found" });
      }

      if (invite.status === "completed") {
        return res.status(400).json({ message: "You have already submitted your meal choices" });
      }

      const isDual = (invite as any).isDual === true;
      const { email, selections, extras, satSelections, tueSelections, satExtras, tueExtras } = req.body;
      if (!email || typeof email !== "string" || email.toLowerCase() !== invite.customerEmail.toLowerCase()) {
        return res.status(403).json({ message: "Email does not match the subscription order" });
      }

      // Look up prices for extras from products DB
      const allProductsList = await storage.getProducts();
      const productPriceMap: Record<string, string> = {};
      for (const p of allProductsList) {
        productPriceMap[p.name] = p.price || "0";
      }

      if (isDual) {
        // ---- DUAL DAY (Saturday + Tuesday) ----
        const satSels: any[] = Array.isArray(satSelections) ? satSelections : [];
        const tueSels: any[] = Array.isArray(tueSelections) ? tueSelections : [];
        if (satSels.length === 0 || tueSels.length === 0) {
          return res.status(400).json({ message: "Please select meals for both Saturday and Tuesday deliveries" });
        }
        const satExtList: any[] = Array.isArray(satExtras) ? satExtras : [];
        const tueExtList: any[] = Array.isArray(tueExtras) ? tueExtras : [];

        const satTotalQty = satSels.reduce((sum: number, s: any) => sum + parseInt(s.quantity, 10), 0);
        const tueTotalQty = tueSels.reduce((sum: number, s: any) => sum + parseInt(s.quantity, 10), 0);
        if (satTotalQty > invite.subscriptionQuantity) {
          return res.status(400).json({ message: `Saturday: you can select up to ${invite.subscriptionQuantity} meals` });
        }
        if (tueTotalQty > invite.subscriptionQuantity) {
          return res.status(400).json({ message: `Tuesday: you can select up to ${invite.subscriptionQuantity} meals` });
        }

        // Resolve address
        let resolvedAddress = invite.deliveryAddress || null;
        let resolvedFulfillment = invite.fulfillmentType || "delivery";
        if (!resolvedAddress) {
          const pastAddr = await storage.getCustomerDeliveryAddress(invite.customerEmail || "", invite.customerName);
          if (pastAddr?.deliveryAddress) {
            resolvedAddress = pastAddr.deliveryAddress;
            resolvedFulfillment = pastAddr.fulfillmentType || "delivery";
          }
        }

        // Build addon charges:
        // - Sat specials selected as meals → charge (special_price - 7.75) surcharge
        // - Sat/Tue extras (oats, soups, other add-ons) → charge full price
        const STANDARD_PRICE_POST = 7.75;
        const SPECIAL_PRICE_POST = 9.75;
        let addonAmountPence = 0;
        const addonLineItems: Array<{ name: string; pricePence: number; quantity: number }> = [];

        for (const sel of satSels) {
          const qty = parseInt(sel.quantity, 10) || 1;
          const unitPrice = parseFloat(productPriceMap[sel.productName] || "0");
          if (Math.abs(unitPrice - SPECIAL_PRICE_POST) < 0.01) {
            const surchargePence = Math.round((unitPrice - STANDARD_PRICE_POST) * 100);
            addonAmountPence += surchargePence * qty;
            addonLineItems.push({ name: `${sel.productName} (special surcharge)`, pricePence: surchargePence, quantity: qty });
          }
        }
        const INCL_OAT_PAT_DUAL = /oat/i;
        const INCL_SOUP_PAT_DUAL = /soup/i;
        let inclOatsLeftDual = (invite as any).includedOats || 0;
        let inclSweetsLeftDual = (invite as any).includedSweetTreats || 0;
        for (const ext of [...satExtList, ...tueExtList]) {
          if (!ext.productName?.trim()) continue;
          const qty = parseInt(ext.quantity, 10) || 1;
          const unitPrice = parseFloat(productPriceMap[ext.productName] || "0");
          if (unitPrice <= 0) continue;
          const isOat = INCL_OAT_PAT_DUAL.test(ext.productName);
          const isSoup = INCL_SOUP_PAT_DUAL.test(ext.productName);
          let chargeableQty = qty;
          if (isOat && inclOatsLeftDual > 0) {
            const free = Math.min(qty, inclOatsLeftDual);
            inclOatsLeftDual -= free;
            chargeableQty -= free;
          } else if (!isOat && !isSoup && inclSweetsLeftDual > 0) {
            const free = Math.min(qty, inclSweetsLeftDual);
            inclSweetsLeftDual -= free;
            chargeableQty -= free;
          }
          if (chargeableQty > 0) {
            const pricePence = Math.round(unitPrice * 100);
            addonAmountPence += pricePence * chargeableQty;
            addonLineItems.push({ name: ext.productName, pricePence, quantity: chargeableQty });
          }
        }

        // Save all selections with deliveryDay tag
        await storage.deleteSubscriptionSelectionsByInviteId(invite.id);
        for (const sel of [...satSels, ...satExtList]) {
          await storage.createSubscriptionSelection({
            inviteId: invite.id,
            productName: sel.productName,
            quantity: parseInt(sel.quantity, 10),
            deliveryDay: 'sat',
          } as any);
        }
        for (const sel of [...tueSels, ...tueExtList]) {
          await storage.createSubscriptionSelection({
            inviteId: invite.id,
            productName: sel.productName,
            quantity: parseInt(sel.quantity, 10),
            deliveryDay: 'tue',
          } as any);
        }

        // Create Saturday order
        const satOrder = await storage.createOrder({
          customerName: invite.customerName,
          customerEmail: invite.customerEmail,
          deliveryAddress: resolvedAddress,
          orderDate: getSubscriptionOperationalOrderDate(invite),
          status: "processing",
          fulfillmentType: resolvedFulfillment as "delivery" | "collection",
          isManual: true,
          isTuesday: false,
        });
        for (const sel of satSels) {
          const qty = parseInt(sel.quantity, 10);
          const unitPrice = parseFloat(productPriceMap[sel.productName] || "7.75");
          // Specials stored at actual price; regular meals at £7.75
          const itemPrice = Math.abs(unitPrice - SPECIAL_PRICE_POST) < 0.01
            ? String(unitPrice) : "7.75";
          await storage.createOrderItem({ orderId: satOrder.id, productId: null, productName: sel.productName, quantity: qty, price: itemPrice });
        }
        for (const ext of satExtList) {
          if (!ext.productName?.trim()) continue;
          const qty = parseInt(ext.quantity, 10) || 1;
          const price = parseFloat(productPriceMap[ext.productName] || "0");
          await storage.createOrderItem({ orderId: satOrder.id, productId: null, productName: ext.productName, quantity: qty, price: price > 0 ? String(price) : "0" });
        }

        // Create Tuesday order
        const tueOrder = await storage.createOrder({
          customerName: invite.customerName,
          customerEmail: invite.customerEmail,
          deliveryAddress: resolvedAddress,
          orderDate: getSubscriptionOperationalOrderDate(invite),
          status: "processing",
          fulfillmentType: resolvedFulfillment as "delivery" | "collection",
          isManual: true,
          isTuesday: true,
        });
        for (const sel of tueSels) {
          await storage.createOrderItem({ orderId: tueOrder.id, productId: null, productName: sel.productName, quantity: parseInt(sel.quantity, 10), price: "7.75" });
        }
        for (const ext of tueExtList) {
          if (!ext.productName?.trim()) continue;
          const qty = parseInt(ext.quantity, 10) || 1;
          const price = parseFloat(productPriceMap[ext.productName] || "0");
          await storage.createOrderItem({ orderId: tueOrder.id, productId: null, productName: ext.productName, quantity: qty, price: price > 0 ? String(price) : "0" });
        }

        await storage.updateSubscriptionInviteStatus(invite.id, "completed");
        await storage.setSubscriptionInviteSelectionsOrder(invite.id, satOrder.id);
        await storage.setSubscriptionInviteTuesdayOrder(invite.id, tueOrder.id);

        // If there are paid add-ons (specials surcharge + extras), create Stripe checkout
        if (addonAmountPence >= 50) {
          try {
            const baseUrl = await getPortalBaseUrl();
            const stripe = await getUncachableStripeClient(await getActiveStripeSecretKey());
            const session = await stripe.checkout.sessions.create({
              payment_method_types: ["card"],
              line_items: addonLineItems.map(item => ({
                price_data: {
                  currency: "gbp",
                  unit_amount: item.pricePence,
                  product_data: { name: item.name },
                },
                quantity: item.quantity,
              })),
              mode: "payment",
              customer_email: invite.customerEmail || undefined,
              success_url: `${baseUrl}/subscribe/${invite.token}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
              cancel_url: `${baseUrl}/subscribe/${invite.token}`,
              metadata: {
                inviteId: String(invite.id),
                customerName: invite.customerName,
                orderId: String(satOrder.id),
              },
            });
            await storage.updateSubscriptionInvitePayment(invite.id, {
              addonAmountPence,
              addonPaid: false,
              addonPaymentToken: session.id,
            });
            return res.json({ success: true, orderId: satOrder.id, tuesdayOrderId: tueOrder.id, checkoutUrl: session.url });
          } catch (stripeError: any) {
            log(`Stripe checkout creation failed (dual): ${stripeError.message}`);
          }
        } else if (addonAmountPence > 0) {
          await storage.updateSubscriptionInvitePayment(invite.id, { addonAmountPence, addonPaid: false });
        }

        return res.json({ success: true, orderId: satOrder.id, tuesdayOrderId: tueOrder.id });
      }

      // ---- SINGLE DAY (original logic) ----
      if (!Array.isArray(selections) || selections.length === 0) {
        return res.status(400).json({ message: "Please select at least one meal" });
      }

      for (const sel of selections) {
        if (!sel.productName || typeof sel.productName !== "string") {
          return res.status(400).json({ message: "Invalid meal selection" });
        }
        const qty = parseInt(sel.quantity, 10);
        if (isNaN(qty) || qty < 1) {
          return res.status(400).json({ message: "Invalid quantity" });
        }
      }

      const totalQty = selections.reduce((sum: number, s: any) => sum + parseInt(s.quantity, 10), 0);
      if (totalQty > invite.subscriptionQuantity) {
        return res.status(400).json({ message: `You can select up to ${invite.subscriptionQuantity} meals` });
      }

      const extrasList: any[] = Array.isArray(extras) ? extras : [];

      // Calculate addon cost: specials surcharge (meals at £9.75 → charge difference) + extras at full price
      const STANDARD_PRICE_SINGLE = 7.75;
      const SPECIAL_PRICE_SINGLE = 9.75;
      let addonAmountPence = 0;
      const addonLineItems: Array<{ name: string; pricePence: number; quantity: number }> = [];
      // Sat-only: specials within quota charge the difference (£2.00 per item)
      if (!invite.isTuesday) {
        for (const sel of selections) {
          const qty = parseInt(sel.quantity, 10) || 1;
          const unitPrice = parseFloat(productPriceMap[sel.productName] || "0");
          if (Math.abs(unitPrice - SPECIAL_PRICE_SINGLE) < 0.01) {
            const surchargePence = Math.round((unitPrice - STANDARD_PRICE_SINGLE) * 100);
            addonAmountPence += surchargePence * qty;
            addonLineItems.push({ name: `${sel.productName} (special surcharge)`, pricePence: surchargePence, quantity: qty });
          }
        }
      }
      const INCL_OAT_PAT = /oat/i;
      const INCL_SOUP_PAT = /soup/i;
      let inclOatsLeft = (invite as any).includedOats || 0;
      let inclSweetsLeft = (invite as any).includedSweetTreats || 0;
      for (const extra of extrasList) {
        if (!extra.productName?.trim()) continue;
        const qty = parseInt(extra.quantity, 10) || 1;
        const unitPrice = parseFloat(productPriceMap[extra.productName] || "0");
        if (unitPrice <= 0) continue;
        const isOat = INCL_OAT_PAT.test(extra.productName);
        const isSoup = INCL_SOUP_PAT.test(extra.productName);
        let chargeableQty = qty;
        if (isOat && inclOatsLeft > 0) {
          const free = Math.min(qty, inclOatsLeft);
          inclOatsLeft -= free;
          chargeableQty -= free;
        } else if (!isOat && !isSoup && inclSweetsLeft > 0) {
          const free = Math.min(qty, inclSweetsLeft);
          inclSweetsLeft -= free;
          chargeableQty -= free;
        }
        if (chargeableQty > 0) {
          const pricePence = Math.round(unitPrice * 100);
          addonAmountPence += pricePence * chargeableQty;
          addonLineItems.push({ name: extra.productName, pricePence, quantity: chargeableQty });
        }
      }

      await storage.deleteSubscriptionSelectionsByInviteId(invite.id);
      for (const sel of [...selections, ...extrasList]) {
        await storage.createSubscriptionSelection({
          inviteId: invite.id,
          productName: sel.productName,
          quantity: parseInt(sel.quantity, 10),
          deliveryDay: invite.isTuesday ? 'tue' : 'sat',
        } as any);
      }

      // Resolve address: use invite address, or fall back to customer's order history
      let resolvedAddress = invite.deliveryAddress || null;
      let resolvedFulfillment = invite.fulfillmentType || "delivery";
      if (!resolvedAddress) {
        const pastAddr = await storage.getCustomerDeliveryAddress(
          invite.customerEmail || "",
          invite.customerName
        );
        if (pastAddr?.deliveryAddress) {
          resolvedAddress = pastAddr.deliveryAddress;
          resolvedFulfillment = pastAddr.fulfillmentType || "delivery";
        }
      }

      const order = await storage.createOrder({
        customerName: invite.customerName,
        customerEmail: invite.customerEmail,
        deliveryAddress: resolvedAddress,
        orderDate: getSubscriptionOperationalOrderDate(invite),
        status: "processing",
        fulfillmentType: resolvedFulfillment as "delivery" | "collection",
        isManual: true,
        isTuesday: invite.isTuesday ?? false,
      });

      for (const sel of selections) {
        const unitPrice = parseFloat(productPriceMap[sel.productName] || "0");
        const itemPrice = !invite.isTuesday && Math.abs(unitPrice - SPECIAL_PRICE_SINGLE) < 0.01
          ? String(unitPrice) : "7.75";
        await storage.createOrderItem({
          orderId: order.id,
          productId: null,
          productName: sel.productName,
          quantity: parseInt(sel.quantity, 10),
          price: itemPrice,
        });
      }
      for (const extra of extrasList) {
        if (!extra.productName?.trim()) continue;
        const qty = parseInt(extra.quantity, 10) || 1;
        const unitPrice = parseFloat(productPriceMap[extra.productName] || "0");
        await storage.createOrderItem({
          orderId: order.id,
          productId: null,
          productName: extra.productName,
          quantity: qty,
          price: unitPrice > 0 ? String(unitPrice) : "0",
        });
      }

      await storage.updateSubscriptionInviteStatus(invite.id, "completed");
      await storage.setSubscriptionInviteSelectionsOrder(invite.id, order.id);

      // If there are paid addons, create a Stripe Checkout session
      if (addonAmountPence >= 50) {
        try {
          const baseUrl = await getPortalBaseUrl();
          const stripe = await getUncachableStripeClient(await getActiveStripeSecretKey());
          const session = await stripe.checkout.sessions.create({
            payment_method_types: ["card"],
            line_items: addonLineItems.map(item => ({
              price_data: {
                currency: "gbp",
                unit_amount: item.pricePence,
                product_data: { name: item.name },
              },
              quantity: item.quantity,
            })),
            mode: "payment",
            customer_email: invite.customerEmail || undefined,
            success_url: `${baseUrl}/subscribe/${invite.token}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${baseUrl}/subscribe/${invite.token}`,
            metadata: {
              inviteId: String(invite.id),
              customerName: invite.customerName,
              orderId: String(order.id),
            },
          });
          await storage.updateSubscriptionInvitePayment(invite.id, {
            addonAmountPence,
            addonPaid: false,
            addonPaymentToken: session.id,
          });
          return res.json({ success: true, orderId: order.id, checkoutUrl: session.url });
        } catch (stripeError: any) {
          log(`Stripe checkout creation failed: ${stripeError.message}`);
          // Fall through and complete without payment link
        }
      } else if (addonAmountPence > 0) {
        await storage.updateSubscriptionInvitePayment(invite.id, {
          addonAmountPence,
          addonPaid: false,
        });
      }

      res.json({ success: true, orderId: order.id });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/subscription-invites/:id/meals", async (req, res) => {
    try {
      const invite = await storage.getSubscriptionInviteById(parseInt(req.params.id));
      if (!invite) return res.status(404).json({ message: "Invite not found" });

      // Anchor product pool to the invite's own week, not today
      const inviteWeekDate = invite.weekFrom ? new Date(invite.weekFrom) : undefined;
      const { weekNumber, categoryName } = await getInviteWeekInfo(invite);
      const weekProducts = await getStrictSubscriptionWeekProducts(categoryName);

      let availableMeals: Array<{ name: string; popularity: number }>;
      let availableExtras: Array<{ name: string; popularity: number }>;

      const SKIP_PAT = /subscription|add\s+delivery/i;
      const OAT_PAT_SD = /oat/i;
      const SOUP_PAT_SD = /soup/i;
      const SPECIAL_PRICE_SD = 9.75;
      const STANDARD_PRICE_SD = 7.75;
      const isSpecialSD = (p: { name: string; price?: string | null }) => {
        const pr = parseFloat(p.price || "0");
        return Math.abs(pr - SPECIAL_PRICE_SD) < 0.01 && !OAT_PAT_SD.test(p.name) && !SOUP_PAT_SD.test(p.name);
      };
      const isRegularMealSD = (p: { name: string; price?: string | null }) =>
        Math.abs(parseFloat(p.price || "0") - STANDARD_PRICE_SD) < 0.01;

      const productPool = weekProducts;
      const isTuesdayInvite = !!(invite as any).isTuesday;

      if (isTuesdayInvite) {
        // Tuesday: regular meals only, no specials; extras = oats + soups
        availableMeals = productPool
          .filter(p => !SKIP_PAT.test(p.name) && isRegularMealSD(p) && !OAT_PAT_SD.test(p.name) && !SOUP_PAT_SD.test(p.name))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(p => ({ name: p.name, popularity: 0 }));
        availableExtras = productPool
          .filter(p => !SKIP_PAT.test(p.name) && (OAT_PAT_SD.test(p.name) || SOUP_PAT_SD.test(p.name)))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(p => ({ name: p.name, popularity: 0 }));
      } else {
        // Saturday: regular meals + specials (£9.75) count as meals; extras = oats/soups/other non-meal
        availableMeals = productPool
          .filter(p => !SKIP_PAT.test(p.name) && (isRegularMealSD(p) || isSpecialSD(p)))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(p => ({ name: p.name, popularity: 0 }));
        availableExtras = productPool
          .filter(p => !SKIP_PAT.test(p.name) && !isRegularMealSD(p) && !isSpecialSD(p) && parseFloat(p.price || "0") > 0)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(p => ({ name: p.name, popularity: 0 }));
      }

      const existingSelections = await storage.getSubscriptionSelections(invite.id);
      const isDual = (invite as any).isDual === true;
      res.json({
        customerName: invite.customerName,
        subscriptionQuantity: invite.subscriptionQuantity,
        isTuesday: invite.isTuesday,
        isDual,
        weekNumber,
        categoryName,
        availableMeals,
        availableExtras,
        selections: existingSelections,
        satSelections: isDual ? existingSelections.filter((s: any) => (s.deliveryDay || 'sat') === 'sat') : existingSelections,
        tueSelections: isDual ? existingSelections.filter((s: any) => s.deliveryDay === 'tue') : [],
        tuesdaySelectionsOrderId: (invite as any).tuesdaySelectionsOrderId || null,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.patch("/api/subscription-invites/:id/selections", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const invite = await storage.getSubscriptionInviteById(id);
      if (!invite) return res.status(404).json({ message: "Invite not found" });

      const { selections, extras, subscriptionQuantity, satSelections, tueSelections, satExtras, tueExtras } = req.body;
      const isDualInvite = (invite as any).isDual === true;

      const effectiveMax = subscriptionQuantity && Number.isInteger(subscriptionQuantity) && subscriptionQuantity > 0
        ? subscriptionQuantity
        : invite.subscriptionQuantity;
      if (effectiveMax !== invite.subscriptionQuantity) {
        await storage.updateSubscriptionInviteQuantity(id, effectiveMax);
      }

      // Backfill address from order history if the invite was created without one
      let resolvedAddress = invite.deliveryAddress || null;
      let resolvedFulfillment = invite.fulfillmentType || "delivery";
      if (!resolvedAddress) {
        const pastAddr = await storage.getCustomerDeliveryAddress(invite.customerEmail || "", invite.customerName);
        if (pastAddr?.deliveryAddress) {
          resolvedAddress = pastAddr.deliveryAddress;
          resolvedFulfillment = pastAddr.fulfillmentType || "delivery";
        }
      }

      if (isDualInvite) {
        // ---- DUAL: handle satSelections + tueSelections ----
        const satSels: any[] = Array.isArray(satSelections) ? satSelections : (Array.isArray(selections) ? selections : []);
        const tueSels: any[] = Array.isArray(tueSelections) ? tueSelections : [];
        const satExtList: any[] = Array.isArray(satExtras) ? satExtras : (Array.isArray(extras) ? extras : []);
        const tueExtList: any[] = Array.isArray(tueExtras) ? tueExtras : [];

        if (satSels.length === 0 || tueSels.length === 0) {
          return res.status(400).json({ message: "Please select meals for both Saturday and Tuesday deliveries" });
        }

        await storage.deleteSubscriptionSelectionsByInviteId(id);
        for (const sel of [...satSels, ...satExtList]) {
          if (!sel.productName?.trim()) continue;
          await storage.createSubscriptionSelection({ inviteId: id, productName: sel.productName, quantity: parseInt(sel.quantity, 10) || 1, deliveryDay: 'sat' } as any);
        }
        for (const sel of [...tueSels, ...tueExtList]) {
          if (!sel.productName?.trim()) continue;
          await storage.createSubscriptionSelection({ inviteId: id, productName: sel.productName, quantity: parseInt(sel.quantity, 10) || 1, deliveryDay: 'tue' } as any);
        }

        // Update or create Saturday order — recover if stored order was deleted
        let satOrderId: number | null = invite.selectionsOrderId ?? null;
        if (satOrderId) {
          const upd = await storage.updateOrder(satOrderId, { orderDate: getSubscriptionOperationalOrderDate(invite), deliveryAddress: resolvedAddress, fulfillmentType: resolvedFulfillment as "delivery" | "collection" });
          if (!upd) satOrderId = null;
        }
        if (!satOrderId) {
          const satOrder = await storage.createOrder({ customerName: invite.customerName, customerEmail: invite.customerEmail, deliveryAddress: resolvedAddress, orderDate: getSubscriptionOperationalOrderDate(invite), status: "processing", fulfillmentType: resolvedFulfillment as "delivery" | "collection", isManual: true, isTuesday: false });
          satOrderId = satOrder.id;
          await storage.setSubscriptionInviteSelectionsOrder(id, satOrderId);
        }
        await storage.deleteOrderItemsByOrderId(satOrderId);
        for (const sel of satSels) { if (!sel.productName?.trim()) continue; await storage.createOrderItem({ orderId: satOrderId!, productId: null, productName: sel.productName, quantity: parseInt(sel.quantity, 10) || 1, price: "7.75" }); }
        for (const ext of satExtList) { if (!ext.productName?.trim()) continue; await storage.createOrderItem({ orderId: satOrderId!, productId: null, productName: ext.productName, quantity: parseInt(ext.quantity, 10) || 1, price: "0" }); }

        // Update or create Tuesday order
        const tueOrderId = (invite as any).tuesdaySelectionsOrderId as number | null;
        if (tueOrderId) {
          await storage.updateOrder(tueOrderId, { orderDate: getSubscriptionOperationalOrderDate(invite), deliveryAddress: resolvedAddress, fulfillmentType: resolvedFulfillment as "delivery" | "collection" });
          await storage.deleteOrderItemsByOrderId(tueOrderId);
          for (const sel of tueSels) { if (!sel.productName?.trim()) continue; await storage.createOrderItem({ orderId: tueOrderId, productId: null, productName: sel.productName, quantity: parseInt(sel.quantity, 10) || 1, price: "7.75" }); }
          for (const ext of tueExtList) { if (!ext.productName?.trim()) continue; await storage.createOrderItem({ orderId: tueOrderId, productId: null, productName: ext.productName, quantity: parseInt(ext.quantity, 10) || 1, price: "0" }); }
        } else {
          const tueOrder = await storage.createOrder({ customerName: invite.customerName, customerEmail: invite.customerEmail, deliveryAddress: resolvedAddress, orderDate: getSubscriptionOperationalOrderDate(invite), status: "processing", fulfillmentType: resolvedFulfillment as "delivery" | "collection", isManual: true, isTuesday: true });
          for (const sel of tueSels) { if (!sel.productName?.trim()) continue; await storage.createOrderItem({ orderId: tueOrder.id, productId: null, productName: sel.productName, quantity: parseInt(sel.quantity, 10) || 1, price: "7.75" }); }
          for (const ext of tueExtList) { if (!ext.productName?.trim()) continue; await storage.createOrderItem({ orderId: tueOrder.id, productId: null, productName: ext.productName, quantity: parseInt(ext.quantity, 10) || 1, price: "0" }); }
          await storage.setSubscriptionInviteTuesdayOrder(id, tueOrder.id);
        }

        await storage.updateSubscriptionInviteStatus(id, "completed");
        const updatedSelections = await storage.getSubscriptionSelections(id);
        return res.json({ success: true, selections: updatedSelections });
      }

      // ---- SINGLE DAY ----
      if (!Array.isArray(selections) || selections.length === 0) {
        return res.status(400).json({ message: "Please select at least one meal" });
      }

      // Only meal selections count against the quota; extras are free
      const totalQty = selections.reduce((sum: number, s: any) => sum + (parseInt(s.quantity, 10) || 0), 0);
      if (totalQty > effectiveMax) {
        return res.status(400).json({ message: `Maximum ${effectiveMax} meals allowed` });
      }

      const extrasList: any[] = Array.isArray(extras) ? extras : [];
      const allSelections = [...selections, ...extrasList];

      await storage.deleteSubscriptionSelectionsByInviteId(id);
      for (const sel of allSelections) {
        if (!sel.productName?.trim()) continue;
        await storage.createSubscriptionSelection({
          inviteId: id,
          productName: sel.productName,
          quantity: parseInt(sel.quantity, 10) || 1,
          deliveryDay: invite.isTuesday ? 'tue' : 'sat',
        } as any);
      }

      // Resolve which order to write items into. If the stored order was deleted, create a fresh one.
      let targetOrderId: number | null = invite.selectionsOrderId ?? null;
      if (targetOrderId) {
        const updated = await storage.updateOrder(targetOrderId, {
          orderDate: getSubscriptionOperationalOrderDate(invite),
          deliveryAddress: resolvedAddress,
          fulfillmentType: resolvedFulfillment as "delivery" | "collection",
        });
        if (!updated) {
          // Order was deleted — fall through to create path
          targetOrderId = null;
        }
      }
      if (!targetOrderId) {
        const order = await storage.createOrder({
          customerName: invite.customerName,
          customerEmail: invite.customerEmail,
          deliveryAddress: resolvedAddress || null,
          orderDate: getSubscriptionOperationalOrderDate(invite),
          status: "processing",
          fulfillmentType: (resolvedFulfillment as "delivery" | "collection") || "delivery",
          isManual: true,
        });
        targetOrderId = order.id;
        await storage.setSubscriptionInviteSelectionsOrder(id, targetOrderId);
      }
      await storage.deleteOrderItemsByOrderId(targetOrderId);
      for (const sel of selections) {
        if (!sel.productName?.trim()) continue;
        await storage.createOrderItem({
          orderId: targetOrderId,
          productId: null,
          productName: sel.productName,
          quantity: parseInt(sel.quantity, 10) || 1,
          price: "7.75",
        });
      }
      for (const extra of extrasList) {
        if (!extra.productName?.trim()) continue;
        await storage.createOrderItem({
          orderId: targetOrderId,
          productId: null,
          productName: extra.productName,
          quantity: parseInt(extra.quantity, 10) || 1,
          price: "0",
        });
      }

      await storage.updateSubscriptionInviteStatus(id, "completed");
      const updatedSelections = await storage.getSubscriptionSelections(id);
      res.json({ success: true, selections: updatedSelections });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/subscription-invites/:id/resend", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ message: "Not authenticated" });
    try {
      const invite = await storage.getSubscriptionInviteById(Number(req.params.id));
      if (!invite) return res.status(404).json({ message: "Invite not found" });
      if (invite.status !== "pending") return res.status(409).json({ message: "Choices already submitted" });
      const mail = await getSubscriptionMailContext();
      if (!mail) return res.status(503).json({ message: "SMTP not configured" });
      const overrideEmail = typeof req.body?.overrideEmail === "string" ? req.body.overrideEmail.trim() : "";
      const result = await sendTrackedSubscriptionInvite(invite, mail, { force: true, overrideEmail });
      if (result === "skipped") return res.status(429).json({ message: "Already sending. Wait a minute before retrying." });
      if (result === "failed") return res.status(502).json({ message: "SMTP did not accept invitation. Check delivery status." });
      res.json({ success: true, to: overrideEmail || invite.customerEmail, overrideTest: !!overrideEmail });
    } catch (error: any) {
      res.status(500).json({ message: String(error?.message || error) });
    }
  });

  // ─── Re-issue payment receipt email ────────────────────────────────────────
  app.post("/api/subscription-invites/:id/resend-receipt", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const invite = await storage.getSubscriptionInviteById(id);
      if (!invite) return res.status(404).json({ message: "Invite not found" });
      if (!invite.addonPaid) return res.status(400).json({ message: "No payment recorded for this invite" });
      if (!invite.customerEmail) return res.status(400).json({ message: "No email address for this customer" });

      const transporter = await getSmtpTransporter();
      if (!transporter) return res.status(500).json({ message: "SMTP not configured" });
      const fromEmail = await getSmtpFromEmail();
      if (!fromEmail) return res.status(500).json({ message: "SMTP from address not configured" });

      const selections = await storage.getSubscriptionSelections(id);
      const firstName = invite.customerName.split(" ")[0];
      const amountPence = invite.addonAmountPence ?? 0;
      const amountFormatted = `£${(amountPence / 100).toFixed(2)}`;

      const itemRows = selections.length > 0
        ? selections.map(sel => `<tr>
            <td style="padding:6px 12px;border-bottom:1px solid #eee;">${sel.productName}</td>
            <td style="padding:6px 12px;border-bottom:1px solid #eee;text-align:center;">${sel.quantity}</td>
            <td style="padding:6px 12px;border-bottom:1px solid #eee;text-align:right;">—</td>
          </tr>`).join("")
        : `<tr><td colspan="3" style="padding:6px 12px;">Add-on extras</td></tr>`;

      const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;color:#333;">
  <h2 style="color:#059669;">Payment Receipt – Simple Kitchen Prep</h2>
  <p>Hi ${firstName},</p>
  <p>Here is a copy of your receipt for your add-on extras this week.</p>
  <table style="width:100%;border-collapse:collapse;margin:20px 0;">
    <thead>
      <tr style="background:#f3f4f6;">
        <th style="padding:8px 12px;text-align:left;">Item</th>
        <th style="padding:8px 12px;text-align:center;">Qty</th>
        <th style="padding:8px 12px;text-align:right;">Amount</th>
      </tr>
    </thead>
    <tbody>${itemRows}</tbody>
    <tfoot>
      <tr>
        <td colspan="2" style="padding:8px 12px;font-weight:bold;text-align:right;">Total paid:</td>
        <td style="padding:8px 12px;font-weight:bold;text-align:right;">${amountFormatted}</td>
      </tr>
    </tfoot>
  </table>
  <p style="color:#6b7280;font-size:13px;">Your meals will be ready for collection/delivery as usual this week. If you have any questions, just reply to this email.</p>
  <p style="color:#6b7280;font-size:13px;">— Simple Kitchen Prep</p>
</div>`;

      await transporter.sendMail({
        from: fromEmail,
        to: invite.customerEmail,
        subject: `Payment Receipt – ${amountFormatted} – Simple Kitchen Prep`,
        html,
      });

      res.json({ success: true, to: invite.customerEmail });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ─── Reset subscription invite: wipe selections + resend email ─────────────
  app.post("/api/subscription-invites/:id/reset", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const invite = await storage.getSubscriptionInviteById(id);
      if (!invite) return res.status(404).json({ message: "Invite not found" });

      const { deletedOrderId } = await storage.resetSubscriptionInvite(id);

      // Resend the invite email
      let emailSent = false;
      const transporter = await getSmtpTransporter();
      if (transporter) {
        const baseUrl = await getPortalBaseUrl();
        const fromEmail = await getSmtpFromEmail();
        const settingsMap = await getSettingsMap();
        const emailSubject = settingsMap.subscription_email_subject || DEFAULT_EMAIL_SUBJECT;
        const emailBodyTemplate = settingsMap.subscription_email_body || DEFAULT_EMAIL_BODY;

        const toEmail = invite.customerEmail;
        if (toEmail) {
          const selectUrl = `${baseUrl}/subscribe/${invite.token}`;
          const firstName = invite.customerName.split(" ")[0];
          const qty = invite.subscriptionQuantity;
          const emailBody = emailBodyTemplate
            .replace(/\{\{firstName\}\}/g, firstName)
            .replace(/\{\{fullName\}\}/g, invite.customerName)
            .replace(/\{\{qty\}\}/g, String(qty))
            .replace(/\{\{url\}\}/g, selectUrl);
          const emailHtml = `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">${emailBody}</div>`;

          await transporter.sendMail({
            from: fromEmail,
            to: toEmail,
            subject: emailSubject
              .replace(/\{\{firstName\}\}/g, firstName)
              .replace(/\{\{fullName\}\}/g, invite.customerName)
              .replace(/\{\{qty\}\}/g, String(qty)),
            html: emailHtml,
          });
          emailSent = true;
        }
      }

      res.json({ success: true, emailSent, deletedOrderId });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ─── Recover a missing manual order from saved selections ─────────────────
  app.post("/api/subscription-invites/:id/recover-order", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const invite = await storage.getSubscriptionInviteById(id);
      if (!invite) return res.status(404).json({ message: "Invite not found" });
      if (invite.status !== "completed") return res.status(400).json({ message: "Invite is not completed" });

      const selections = await storage.getSubscriptionSelections(id);
      if (selections.length === 0) return res.status(400).json({ message: "No selections saved for this invite" });

      // Safety check: if the existing order is still there, don't duplicate it
      if (invite.selectionsOrderId) {
        const existingOrder = await storage.getOrder(invite.selectionsOrderId);
        if (existingOrder) return res.status(400).json({ message: "Order already exists" });
      }

      // Resolve delivery address from the invite or order history
      let resolvedAddress = invite.deliveryAddress || null;
      let resolvedFulfillment = (invite.fulfillmentType as "delivery" | "collection") || "delivery";
      if (!resolvedAddress) {
        const pastAddr = await storage.getCustomerDeliveryAddress(invite.customerEmail || "", invite.customerName);
        if (pastAddr?.deliveryAddress) {
          resolvedAddress = pastAddr.deliveryAddress;
          resolvedFulfillment = (pastAddr.fulfillmentType as "delivery" | "collection") || "delivery";
        }
      }

      const order = await storage.createOrder({
        customerName: invite.customerName,
        customerEmail: invite.customerEmail,
        deliveryAddress: resolvedAddress || null,
        orderDate: getSubscriptionOperationalOrderDate(invite),
        status: "processing",
        fulfillmentType: resolvedFulfillment,
        isManual: true,
      });

      for (const sel of selections.filter(s => !s.deliveryDay || s.deliveryDay === "sat")) {
        if (!sel.productName?.trim()) continue;
        await storage.createOrderItem({ orderId: order.id, productId: null, productName: sel.productName, quantity: sel.quantity, price: "7.75" });
      }

      await storage.setSubscriptionInviteSelectionsOrder(id, order.id);
      res.json({ success: true, orderId: order.id });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/subscription-invites/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const invite = await storage.getSubscriptionInviteById(id);
      if (!invite) return res.status(404).json({ message: "Invite not found" });
      await storage.deleteSubscriptionInvite(id);
      res.json({ ok: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Returns the most recent website (WooCommerce) order + items for each recurring customer,
  // keyed by recurringOrder.id. Used to preview "last order" in the templates table.
  app.get("/api/recurring-orders/previous-orders", async (req, res) => {
    try {
      const recurringList = await storage.getRecurringOrders();

      // All orders (including manual stamps), newest-first
      const allOrders = await storage.getOrders();
      const sorted = [...allOrders]
        .sort((a, b) => new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime());

      // Map customerName (lowercase) → most recent order
      const byCustomer = new Map<string, typeof sorted[0]>();
      for (const o of sorted) {
        const key = o.customerName.toLowerCase().trim();
        if (!byCustomer.has(key)) byCustomer.set(key, o);
      }

      const result: Record<number, { items: { productName: string; quantity: number }[]; orderDate: string }> = {};
      for (const ro of recurringList) {
        const last = byCustomer.get(ro.customerName.toLowerCase().trim());
        if (last) {
          const items = await storage.getOrderItems(last.id);
          result[ro.id] = {
            items: items.map(i => ({ productName: i.productName, quantity: i.quantity })),
            orderDate: last.orderDate instanceof Date ? last.orderDate.toISOString() : String(last.orderDate),
          };
        }
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  app.get("/api/recurring-orders", async (req, res) => {
    try {
      const recurringOrdersList = await storage.getRecurringOrders();
      const result = [];
      for (const ro of recurringOrdersList) {
        const items = await storage.getRecurringOrderItems(ro.id);
        result.push({ ...ro, items });
      }
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/recurring-orders", async (req, res) => {
    try {
      const { items, ...orderData } = req.body;
      if (!orderData.customerName || typeof orderData.customerName !== "string") {
        return res.status(400).json({ message: "Customer name is required" });
      }
      // Prevent duplicates: if same name+day already exists, update instead of create
      const allExisting = await storage.getRecurringOrders();
      const isTuesday = orderData.isTuesday !== false;
      const duplicate = allExisting.find(
        r => r.customerName.toLowerCase().trim() === orderData.customerName.toLowerCase().trim()
          && r.isTuesday === isTuesday
      );
      if (duplicate) {
        const updates: any = {};
        if (orderData.deliveryAddress !== undefined) updates.deliveryAddress = orderData.deliveryAddress || null;
        if (orderData.fulfillmentType !== undefined) updates.fulfillmentType = orderData.fulfillmentType;
        if (orderData.notes !== undefined) updates.notes = orderData.notes || null;
        if (Object.keys(updates).length > 0) await storage.updateRecurringOrder(duplicate.id, updates);
        if (items && Array.isArray(items)) {
          await storage.deleteRecurringOrderItemsByOrderId(duplicate.id);
          for (const item of items) {
            if (item.productName && item.productName.trim()) {
              await storage.createRecurringOrderItem({ recurringOrderId: duplicate.id, productName: item.productName, quantity: item.quantity || 1 });
            }
          }
        }
        const orderItems = await storage.getRecurringOrderItems(duplicate.id);
        return res.json({ ...duplicate, ...updates, items: orderItems });
      }
      const ro = await storage.createRecurringOrder({
        customerName: orderData.customerName,
        deliveryAddress: orderData.deliveryAddress || null,
        fulfillmentType: orderData.fulfillmentType || "delivery",
        active: orderData.active !== false,
        isTuesday: orderData.isTuesday !== false,
        notes: orderData.notes || null,
      });
      if (items && Array.isArray(items)) {
        for (const item of items) {
          if (item.productName && item.productName.trim()) {
            await storage.createRecurringOrderItem({
              recurringOrderId: ro.id,
              productName: item.productName,
              quantity: item.quantity || 1,
            });
          }
        }
      }
      const orderItems = await storage.getRecurringOrderItems(ro.id);
      res.json({ ...ro, items: orderItems });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.patch("/api/recurring-orders/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const existing = await storage.getRecurringOrder(id);
      if (!existing) {
        return res.status(404).json({ message: "Recurring order not found" });
      }
      const { items, ...updates } = req.body;
      const orderUpdate: any = {};
      if (updates.customerName !== undefined) orderUpdate.customerName = updates.customerName;
      if (updates.deliveryAddress !== undefined) orderUpdate.deliveryAddress = updates.deliveryAddress;
      if (updates.fulfillmentType !== undefined) orderUpdate.fulfillmentType = updates.fulfillmentType;
      if (updates.active !== undefined) orderUpdate.active = updates.active;
      if (updates.isTuesday !== undefined) orderUpdate.isTuesday = updates.isTuesday;
      if (updates.notes !== undefined) orderUpdate.notes = updates.notes;

      const updated = Object.keys(orderUpdate).length > 0
        ? await storage.updateRecurringOrder(id, orderUpdate)
        : existing;

      if (items && Array.isArray(items)) {
        await storage.deleteRecurringOrderItemsByOrderId(id);
        for (const item of items) {
          if (item.productName && item.productName.trim()) {
            await storage.createRecurringOrderItem({
              recurringOrderId: id,
              productName: item.productName,
              quantity: item.quantity || 1,
            });
          }
        }
      }

      // Sync changes to this week's already-stamped manual order (if one exists)
      const hasFieldChanges = Object.keys(orderUpdate).length > 0;
      const hasItemChanges = items && Array.isArray(items);
      if (hasFieldChanges || hasItemChanges) {
        const effectiveName = (orderUpdate.customerName || existing.customerName) as string;
        const effectiveIsTuesday = updates.isTuesday !== undefined ? !!updates.isTuesday : !!existing.isTuesday;

        // The week on screen (Saturday 12:00 → next Saturday 11:59), else this week.
        const syncWeek = staffWeek(req) ?? operationalWeek(0);
        const weekOrders = await storage.getOrders(syncWeek.from, syncWeek.to);
        const matchingOrders = weekOrders.filter(o =>
          o.isManual &&
          o.customerName.toLowerCase().trim() === effectiveName.toLowerCase().trim() &&
          (effectiveIsTuesday ? !!o.isTuesday : !o.isTuesday)
        );

        for (const order of matchingOrders) {
          // Sync order-level fields that changed
          const orderFieldSync: any = {};
          if (orderUpdate.customerName !== undefined) orderFieldSync.customerName = orderUpdate.customerName;
          if (orderUpdate.deliveryAddress !== undefined) orderFieldSync.deliveryAddress = orderUpdate.deliveryAddress;
          if (orderUpdate.fulfillmentType !== undefined) orderFieldSync.fulfillmentType = orderUpdate.fulfillmentType;
          if (orderUpdate.notes !== undefined) orderFieldSync.notes = orderUpdate.notes;
          if (Object.keys(orderFieldSync).length > 0) {
            await storage.updateOrder(order.id, orderFieldSync);
          }

          // Sync items if they changed
          if (hasItemChanges) {
            await storage.deleteOrderItemsByOrderId(order.id);
            for (const item of items!) {
              if (item.productName && item.productName.trim()) {
                await storage.createOrderItem({
                  orderId: order.id,
                  productId: null,
                  productName: item.productName,
                  quantity: item.quantity || 1,
                  price: "0",
                });
              }
            }
          }
        }
      }

      const orderItems = await storage.getRecurringOrderItems(id);
      res.json({ ...updated, items: orderItems });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Delete all manual (stamped) orders for the current week.
  // MUST be registered before the generic /:id route so Express doesn't swallow it.
  // Subscription orders (linked via selections_order_id / tuesday_selections_order_id) are protected.
  app.delete("/api/recurring-orders/stamps-this-week", async (req, res) => {
    try {
      const week = staffWeek(req);
      if (!week) return res.status(400).json({ message: "Invalid week" });
      const thisWeekOrders = await storage.getOrders(week.from, week.to);
      const manualOrders = thisWeekOrders.filter(o => o.isManual);

      // Collect all order IDs that belong to subscription invites — never delete these
      const subscriptionOrderIds = await storage.getSubscriptionOriginOrderIds();

      let deleted = 0;
      let skipped = 0;
      for (const o of manualOrders) {
        if (subscriptionOrderIds.has(o.id)) {
          skipped++;
          continue;
        }
        await storage.deleteOrderItemsByOrderId(o.id);
        await storage.deleteOrder(o.id);
        deleted++;
      }
      res.json({ deleted, skipped });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/recurring-orders/:id", async (req, res) => {
    if (!req.session?.userId) return res.status(401).json({ message: "Not authenticated" });
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return res.status(400).json({ message: "Invalid recurring customer ID" });
    }
    try {
      const existing = await storage.getRecurringOrder(id);
      if (!existing) return res.status(404).json({ message: "Recurring customer template not found" });
      // Only removes the template. Existing stamped orders remain untouched.
      await storage.deleteRecurringOrder(id);
      res.json({ success: true, id });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/recurring-orders/:id/stamp", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const ro = await storage.getRecurringOrder(id);
      if (!ro) return res.status(404).json({ message: "Not found" });
      const templateItems = await storage.getRecurringOrderItems(id);
      const itemsToUse = (req.body.items && Array.isArray(req.body.items))
        ? req.body.items
        : templateItems;
      const week = staffWeek(req);
      if (!week) return res.status(400).json({ message: "Invalid week" });
      const order = await storage.createOrder({
        customerName: ro.customerName,
        deliveryAddress: ro.deliveryAddress || null,
        fulfillmentType: ro.fulfillmentType,
        orderDate: staffOrderDate(week),
        status: "processing",
        isManual: true,
        isTuesday: ro.isTuesday,
        notes: ro.notes || null,
      });
      for (const item of itemsToUse) {
        if (!item.productName?.trim()) continue;
        await storage.createOrderItem({
          orderId: order.id,
          productId: null,
          productName: item.productName,
          quantity: item.quantity || 1,
          price: "0",
        });
      }
      const orderItems = await storage.getOrderItems(order.id);
      res.json({ ...order, items: orderItems });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/recurring-orders/deduplicate", async (req, res) => {
    try {
      const all = await storage.getRecurringOrders();
      const groups = new Map<string, typeof all>();
      for (const ro of all) {
        const key = `${ro.customerName.toLowerCase().trim()}|${ro.isTuesday}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(ro);
      }
      let removed = 0;
      for (const [, group] of groups) {
        if (group.length <= 1) continue;
        // Score each entry: prefer having an address + items
        const scored = await Promise.all(group.map(async ro => {
          const items = await storage.getRecurringOrderItems(ro.id);
          const score = (ro.deliveryAddress ? 2 : 0) + (items.length > 0 ? 1 : 0);
          return { ro, score };
        }));
        scored.sort((a, b) => b.score - a.score || a.ro.id - b.ro.id);
        // Keep the best one, delete the rest
        for (const { ro } of scored.slice(1)) {
          await storage.deleteRecurringOrder(ro.id);
          removed++;
        }
      }
      res.json({ removed });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/recurring-orders/generate", async (req, res) => {
    try {
      const week = staffWeek(req);
      if (!week) return res.status(400).json({ message: "Invalid week" });
      const recurringOrdersList = await storage.getRecurringOrders();
      const active = recurringOrdersList.filter(ro => ro.active && ro.isTuesday !== false);
      if (active.length === 0) {
        return res.json({ created: 0, message: "No active recurring orders" });
      }

      let created = 0;
      for (const ro of active) {
        const items = await storage.getRecurringOrderItems(ro.id);
        if (items.length === 0) continue;

        const order = await storage.createOrder({
          customerName: ro.customerName,
          deliveryAddress: ro.deliveryAddress || null,
          fulfillmentType: ro.fulfillmentType,
          orderDate: staffOrderDate(week),
          status: "processing",
          isManual: true,
          isTuesday: ro.isTuesday,
        });

        for (const item of items) {
          await storage.createOrderItem({
            orderId: order.id,
            productId: null,
            productName: item.productName,
            quantity: item.quantity,
            price: "0",
          });
        }
        created++;
      }

      res.json({ created, total: active.length });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/recurring-orders/generate-saturday", async (req, res) => {
    try {
      const week = staffWeek(req);
      if (!week) return res.status(400).json({ message: "Invalid week" });
      const recurringOrdersList = await storage.getRecurringOrders();
      const active = recurringOrdersList.filter(ro => ro.active && ro.isTuesday === false);
      if (active.length === 0) {
        return res.json({ created: 0, message: "No active Saturday recurring orders" });
      }

      let created = 0;
      for (const ro of active) {
        const items = await storage.getRecurringOrderItems(ro.id);
        if (items.length === 0) continue;

        const order = await storage.createOrder({
          customerName: ro.customerName,
          deliveryAddress: ro.deliveryAddress || null,
          fulfillmentType: ro.fulfillmentType,
          orderDate: staffOrderDate(week),
          status: "processing",
          isManual: true,
          isTuesday: false,
        });

        for (const item of items) {
          await storage.createOrderItem({
            orderId: order.id,
            productId: null,
            productName: item.productName,
            quantity: item.quantity,
            price: "0",
          });
        }
        created++;
      }

      res.json({ created, total: active.length });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });


  // Smart stamp: create this week's orders for all active recurring customers,
  // using each customer's most recent actual order as the template and mapping to the current week's menu.
  app.post("/api/recurring-orders/smart-stamp-all", async (req, res) => {
    try {
      const week = staffWeek(req);
      if (!week) return res.status(400).json({ message: "Invalid week" });
      // Meal price floor: anything at or above this price is a "meal" (included in subscription).
      // Using a floor rather than an exact price makes the stamp robust across price changes
      // (e.g. £7.50 → £7.75) without needing a code deploy each time.
      const MEAL_PRICE_FLOOR = 6.00;

      // Resolve current week's menu
      const { categoryName } = await getCurrentWeekInfo(week.from);
      const allProducts = await storage.getProducts();
      const weekProducts = allProducts.filter(p => p.category === categoryName);
      const menuProducts = weekProducts.length > 0 ? weekProducts : allProducts;
      const menuMeals = menuProducts.filter(p => {
        const pr = parseFloat(p.price || "0");
        return pr >= MEAL_PRICE_FLOOR;
      });
      const menuExtras = menuProducts.filter(p => {
        const pr = parseFloat(p.price || "0");
        return pr > 0 && pr < MEAL_PRICE_FLOOR;
      });

      // Active recurring customers
      const recurringOrdersList = await storage.getRecurringOrders();
      const active = recurringOrdersList.filter(ro => ro.active);
      if (active.length === 0) return res.json({ created: 0, skipped: 0, total: 0, details: [] });

      // This week's manual orders (for dedup check)
      const thisWeekOrders = await storage.getOrders(week.from, week.to);

      // Search back up to 52 weeks for the most recent order per customer.
      // We stop at the start of the current week (week.from) so we never use a
      // just-created stamp as the basis for itself — the dedup check above covers
      // orders that already exist this week.
      // Searching a full year means customers who skipped several weeks (or placed
      // an order between windows, e.g. Thursday afternoon after the Thu-07:00 cutoff)
      // are always found rather than falling back to the stale template.
      const oneYearAgo = new Date(week.from);
      oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);
      const recentOrders = await storage.getOrders(oneYearAgo, week.from);
      const recentWithItems = await Promise.all(
        recentOrders.map(async o => ({ ...o, items: await storage.getOrderItems(o.id) }))
      );
      // Sort newest-first so .find() picks the most recent match
      recentWithItems.sort((a, b) => new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime());

      // Detect the primary protein / ingredient category of a meal by its name.
      // Returns a stable category key used for matching across weeks.
      function detectProtein(name: string): string | null {
        const CATEGORIES: Array<{ key: string; re: RegExp }> = [
          { key: "oats",    re: /oat|porridge|overnight/i },
          { key: "chicken", re: /chicken/i },
          { key: "beef",    re: /beef|steak|bolognese|mince/i },
          { key: "lamb",    re: /lamb|kofta/i },
          { key: "pork",    re: /pork|ham\b/i },
          { key: "turkey",  re: /turkey/i },
          { key: "salmon",  re: /salmon/i },
          { key: "fish",    re: /fish|tuna|cod|haddock|prawn|shrimp|seafood/i },
          { key: "veg",     re: /vegetarian|vegan|tofu|lentil|bean|chickpea|falafel|halloumi|quorn/i },
        ];
        for (const { key, re } of CATEGORIES) {
          if (re.test(name)) return key;
        }
        return null;
      }

      // Helper: build items from a source item list mapped to the current week's menu.
      // Strategy (in priority order):
      //  1. Exact name match — same product exists this week → keep it.
      //  2. Protein/category match — find a this-week meal in the same protein category.
      //  3. Any remaining quantity — fill from unused current-week meals (predictable order, not random).
      function resolveItems(
        sourceItems: Array<{ productName: string; quantity: number; price?: string | null }>,
        allMeals: typeof menuMeals,
        allExtras: typeof menuExtras,
      ) {
        const SKIP = /add\s+delivery|subscription/i;
        const src = sourceItems.filter(i => !SKIP.test(i.productName));

        // Resolve the effective price for a source item.
        // Stamped orders often store price=0; fall back to the known product catalogue price.
        function effectivePrice(item: { productName: string; price?: string | null }): number {
          const linePrice = parseFloat(item.price || "0");
          if (linePrice > 0) return linePrice;
          // Look up real price from the full product list (matched by name, case-insensitive)
          const catalogProduct = allProducts.find(p => p.name.toLowerCase() === item.productName.toLowerCase());
          return catalogProduct ? parseFloat(catalogProduct.price || "0") : 0;
        }

        // Separate meals vs extras using the effective (catalogue-resolved) price.
        // Price floor approach: anything >= MEAL_PRICE_FLOOR is a meal, otherwise an extra.
        // Unknown price (0) defaults to meal — safer than dropping items.
        const mealSrc = src.filter(i => {
          const pr = effectivePrice(i);
          return pr <= 0 || pr >= MEAL_PRICE_FLOOR;
        });
        const extraSrc = src.filter(i => {
          const pr = effectivePrice(i);
          return pr > 0 && pr < MEAL_PRICE_FLOOR;
        });

        const totalMealQty = mealSrc.reduce((s, i) => s + i.quantity, 0);
        const resolved: Array<{ productName: string; quantity: number; price: string; productId: number | null }> = [];

        // --- Meals ---
        if (totalMealQty > 0) {
          type MenuMeal = (typeof menuMeals)[0];
          const usedMeals = new Map<string, { product: MenuMeal; qty: number }>();

          function assign(product: MenuMeal, qty: number) {
            const ex = usedMeals.get(product.name);
            if (ex) ex.qty += qty; else usedMeals.set(product.name, { product, qty });
          }

          let remaining = totalMealQty;

          // Pass 1: exact name match
          for (const item of mealSrc) {
            const match = allMeals.find(m => m.name.toLowerCase() === item.productName.toLowerCase());
            if (match) { assign(match, item.quantity); remaining -= item.quantity; }
          }

          if (remaining > 0) {
            // Build protein demand from items NOT yet matched by name
            const unmatched = mealSrc.filter(
              item => !allMeals.some(m => m.name.toLowerCase() === item.productName.toLowerCase())
            );

            // Group current-week meals by protein category (unused meals first)
            const unusedMeals = allMeals.filter(m => !usedMeals.has(m.name));
            const mealsByProtein = new Map<string, MenuMeal[]>();
            for (const m of unusedMeals) {
              const cat = detectProtein(m.name) ?? "__other__";
              const arr = mealsByProtein.get(cat) ?? [];
              arr.push(m);
              mealsByProtein.set(cat, arr);
            }

            // Pass 2: match by protein category using unmatched source items
            for (const item of unmatched) {
              const cat = detectProtein(item.productName);
              const candidates = cat ? (mealsByProtein.get(cat) ?? []) : [];
              if (candidates.length > 0) {
                // Take from the front of the candidates list (stable, alphabetical)
                const pick = candidates.shift()!;
                assign(pick, item.quantity);
                remaining -= item.quantity;
                // Remove this category list if now empty
                if (candidates.length === 0) mealsByProtein.delete(cat!);
              }
            }

            // Pass 3: fill any remaining quantity from unused meals (stable order)
            if (remaining > 0) {
              const pool = allMeals.filter(m => !usedMeals.has(m.name));
              const fallback = pool.length > 0 ? pool : allMeals;
              for (let i = 0; remaining > 0; i++, remaining--) {
                assign(fallback[i % fallback.length], 1);
              }
            }
          }

          for (const { product, qty } of usedMeals.values()) {
            resolved.push({ productName: product.name, quantity: qty, price: product.price || "7.75", productId: product.id });
          }
        }

        // --- Extras / add-ons (oats, soups, etc.) ---
        // Rotation counters per protein category so multiple extras of the same type
        // (e.g. two different oat flavours from last week) each get a different this-week variant.
        const catRotation = new Map<string, number>();

        for (const ex of extraSrc) {
          const srcPrice = ex.price || "0";
          // 1. Exact name match
          const exact = allExtras.find(m => m.name.toLowerCase() === ex.productName.toLowerCase());
          if (exact) {
            resolved.push({ productName: exact.name, quantity: ex.quantity, price: exact.price || srcPrice, productId: exact.id });
            continue;
          }
          // 2. Protein/category match with rotation — e.g. last-week oats → spread across this-week oat variants
          const srcCat = detectProtein(ex.productName);
          if (srcCat) {
            const catPool = allExtras.filter(m => detectProtein(m.name) === srcCat);
            if (catPool.length > 0) {
              const idx = catRotation.get(srcCat) ?? 0;
              catRotation.set(srcCat, idx + 1);
              const catMatch = catPool[idx % catPool.length];
              resolved.push({ productName: catMatch.name, quantity: ex.quantity, price: catMatch.price || srcPrice, productId: catMatch.id });
              continue;
            }
          }
          // 3. Same price tier
          const srcEffectivePrice = effectivePrice(ex);
          const samePrice = allExtras.find(m => Math.abs(parseFloat(m.price || "0") - srcEffectivePrice) < 0.01);
          if (samePrice) {
            resolved.push({ productName: samePrice.name, quantity: ex.quantity, price: samePrice.price || srcPrice, productId: samePrice.id });
            continue;
          }
          // 4. Keep original (not in current menu — keep as-is so admin can review)
          resolved.push({ productName: ex.productName, quantity: ex.quantity, price: srcPrice, productId: null });
        }

        return resolved;
      }

      let created = 0;
      let skipped = 0;
      const details: string[] = [];

      for (const ro of active) {
        // Dedup: skip if a manual order for this customer+day already exists this week
        const alreadyExists = thisWeekOrders.some(
          o => o.customerName.toLowerCase().trim() === ro.customerName.toLowerCase().trim()
            && !!o.isTuesday === !!ro.isTuesday && o.isManual
        );
        if (alreadyExists) {
          skipped++;
          details.push(`${ro.customerName} (${ro.isTuesday ? "Tue" : "Sat"}): already stamped this week — skipped`);
          continue;
        }

        // Find most recent order for this customer + day (up to 3 weeks back), newest-first.
        // If no same-day order exists, fall back to any recent order from that customer
        // (e.g. Sat order used as basis for Tue stamp) rather than the stale template.
        const customerKey = ro.customerName.toLowerCase().trim();
        const lastOrder =
          recentWithItems.find(
            o => o.customerName.toLowerCase().trim() === customerKey
              && !!o.isTuesday === !!ro.isTuesday
          ) ??
          recentWithItems.find(
            o => o.customerName.toLowerCase().trim() === customerKey
          );

        let newItems: ReturnType<typeof resolveItems>;

        if (lastOrder && lastOrder.items.length > 0) {
          newItems = resolveItems(
            lastOrder.items.map(i => ({ productName: i.productName, quantity: i.quantity, price: i.price })),
            menuMeals,
            menuExtras,
          );
          const daysAgo = Math.round((Date.now() - new Date(lastOrder.orderDate).getTime()) / 86400000);
          details.push(`${ro.customerName} (${ro.isTuesday ? "Tue" : "Sat"}): based on order from ${daysAgo}d ago (${new Date(lastOrder.orderDate).toLocaleDateString("en-GB")})`);
        } else {
          // Fall back to stored template — treat all template items as £7.75 meals
          const templateItems = await storage.getRecurringOrderItems(ro.id);
          if (templateItems.length === 0) {
            skipped++;
            details.push(`${ro.customerName} (${ro.isTuesday ? "Tue" : "Sat"}): no template or last week's order — skipped`);
            continue;
          }
          newItems = resolveItems(
            templateItems.map(i => ({ productName: i.productName, quantity: i.quantity, price: "7.75" })),
            menuMeals,
            menuExtras,
          );
          details.push(`${ro.customerName} (${ro.isTuesday ? "Tue" : "Sat"}): based on stored template (no last week order found)`);
        }

        if (newItems.length === 0) {
          skipped++;
          details.push(`${ro.customerName} (${ro.isTuesday ? "Tue" : "Sat"}): no items resolved — skipped`);
          continue;
        }

        const order = await storage.createOrder({
          customerName: ro.customerName,
          deliveryAddress: ro.deliveryAddress || null,
          fulfillmentType: ro.fulfillmentType,
          orderDate: staffOrderDate(week),
          status: "processing",
          isManual: true,
          isTuesday: ro.isTuesday,
          notes: ro.notes || null,
        });

        for (const item of newItems) {
          await storage.createOrderItem({
            orderId: order.id,
            productId: item.productId,
            productName: item.productName,
            quantity: item.quantity,
            price: item.price,
          });
        }

        created++;
      }

      res.json({ created, skipped, total: active.length, details });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Read-only independent reconciliation of recorded line items, labels and duplicate candidates.
  app.get("/api/weekly-verify", async (req,res) => {
    if (!req.session?.userId) return res.status(401).json({message:"Unauthorized"});
    try {
      const from=new Date(String(req.query.from||"")),to=new Date(String(req.query.to||""));
      if(!Number.isFinite(from.getTime())||!Number.isFinite(to.getTime())||to<from||to.getTime()-from.getTime()>15*86400000)
        return res.status(400).json({message:"Invalid weekly date range"});
      const orders=await storage.getOrders(from,to);
      const itemsByOrder=await storage.getOrderItemsBatch(orders.map(o=>o.id));
      const products=await storage.getProducts();
      const byId=new Map(products.map(p=>[p.id,p]));
      const byName=new Map(products.map(p=>[p.name.trim().toLowerCase(),p]));
      const isXmas=(item:{productId?:number|null;productName:string})=>{
        const p=(item.productId?byId.get(item.productId):undefined)||byName.get(item.productName.trim().toLowerCase());
        return /(^|\\W)(xmas|christmas)(\\W|$)/i.test(p?.category||"");
      };
      const included=orders.map(o=>({...o,items:(itemsByOrder.get(o.id)||[]).filter(i=>!isXmas(i))}))
        .filter(o=>o.items.length>0&&!["cancelled","refunded","failed","trash"].includes((o.status||"").toLowerCase()));
      const productionItems=included.flatMap(o=>o.items.filter(i=>!/meal\\s+subscription|add\\s+delivery|gift\\s*card/i.test(i.productName))
        .map(i=>({orderId:o.id,wooId:o.wooId,customerName:o.customerName,customerEmail:o.customerEmail,isTuesday:o.isTuesday,productName:i.productName,quantity:i.quantity,price:i.price})));
      const productMap=new Map<string,{productName:string;quantity:number;orders:{orderId:number;customerName:string;quantity:number}[]}>();
      for(const i of productionItems){
        const k=i.productName.trim().toLowerCase();
        const p=productMap.get(k)||{productName:i.productName,quantity:0,orders:[]};
        p.quantity+=i.quantity;p.orders.push({orderId:i.orderId,customerName:i.customerName,quantity:i.quantity});productMap.set(k,p);
      }
      const duplicates:{first:number;second:number;customerName:string;reason:string}[]=[];
      const basket=(o:typeof included[number])=>o.items.map(i=>[i.productName.trim().toLowerCase(),i.quantity].join(":")).sort().join("|");
      for(let i=0;i<included.length;i++)for(let j=i+1;j<included.length;j++){
        const a=included[i],b=included[j];
        if(a.isTuesday!==b.isTuesday||!basket(a)||basket(a)!==basket(b))continue;
        const sameMail=!!a.customerEmail&&a.customerEmail.toLowerCase()===b.customerEmail?.toLowerCase();
        const sameName=a.customerName.trim().toLowerCase()===b.customerName.trim().toLowerCase();
        if(!sameMail&&!sameName)continue;
        const delta=Math.abs(new Date(a.orderDate).getTime()-new Date(b.orderDate).getTime())/60000;
        if(delta<=20)duplicates.push({first:a.id,second:b.id,customerName:a.customerName,reason:`Matching basket within ${Math.round(delta)} minutes`});
      }
      res.setHeader("Cache-Control","no-store");
      res.json({checkedAt:new Date().toISOString(),orderCount:included.length,totalUnits:productionItems.reduce((n,i)=>n+i.quantity,0),
        products:[...productMap.values()].sort((a,b)=>a.productName.localeCompare(b.productName)),duplicates,
        orders:included.map(o=>({id:o.id,wooId:o.wooId,customerName:o.customerName,isTuesday:o.isTuesday,
          items:o.items.map(i=>({name:i.productName,quantity:i.quantity}))}))});
    }catch(e:any){res.status(500).json({message:e.message})}
  });

  app.get("/api/weekly-stats", async (req, res) => {
    try {
      const from = req.query.from ? new Date(req.query.from as string) : undefined;
      const to = req.query.to ? new Date(req.query.to as string) : undefined;
      if (!from || !to) {
        return res.status(400).json({ message: "from and to query parameters are required" });
      }

      const ordersList = await storage.getOrders(from, to);
      const ordersWithItems = await Promise.all(
        ordersList.map(async (order) => {
          const items = await storage.getOrderItems(order.id);
          return { ...order, items };
        })
      );
      const festiveProducts = (await storage.getProducts()).filter(p=>/(^|\W)(xmas|christmas)(\W|$)/i.test(p.category||""));
      const festiveIds = new Set(festiveProducts.map(p=>p.id));
      const festiveNames = new Set(festiveProducts.map(p=>p.name.trim().toLowerCase()));
      for(const o of ordersWithItems){
        o.items = o.items.filter(i=>!(i.productId && festiveIds.has(i.productId)) && !festiveNames.has(i.productName.trim().toLowerCase()));
      }
      const regularOrders = ordersWithItems.filter(o=>o.items.length>0);
      applyAddDeliveryUpgrades(regularOrders);

      const priorOrders = await storage.getOrders(undefined, new Date(from.getTime() - 1));

      let mealsSold = 0;
      let revenue = 0;
      const mealCounts: Record<string, number> = {};

      const subscriptionPattern = /meal\s+subscription\s*-\s*(\d+)/i;

      for (const order of regularOrders) {
        revenue += parseFloat((order as any).shippingTotal || "0");
        for (const item of order.items) {
          if (subscriptionPattern.test(item.productName)) continue;
          const lineValue = order.isManual
            ? parseFloat(item.price || "0") * item.quantity
            : parseFloat(item.price || "0");
          revenue += lineValue;
          if (!item.productName.toLowerCase().includes("add delivery")) {
            mealsSold += item.quantity;
            mealCounts[item.productName] = (mealCounts[item.productName] || 0) + item.quantity;
          }
        }
      }

      const orderCount = regularOrders.length;
      const avgOrderValue = orderCount > 0 ? revenue / orderCount : 0;

      const deliveryStops = regularOrders.filter(o => o.fulfillmentType === "delivery").length;

      const priorEmails = new Set<string>();
      const priorNames = new Set<string>();
      for (const o of priorOrders) {
        if (o.customerEmail) priorEmails.add(o.customerEmail.toLowerCase());
        priorNames.add(o.customerName.toLowerCase());
      }

      let newCustomers = 0;
      let returningCustomers = 0;
      const counted = new Set<string>();
      for (const o of regularOrders) {
        const key = o.customerEmail ? o.customerEmail.toLowerCase() : o.customerName.toLowerCase();
        if (counted.has(key)) continue;
        counted.add(key);
        const isPrior = o.customerEmail
          ? priorEmails.has(o.customerEmail.toLowerCase())
          : priorNames.has(o.customerName.toLowerCase());
        if (isPrior) {
          returningCustomers++;
        } else {
          newCustomers++;
        }
      }

      let topSeller = "-";
      let worstSeller = "-";
      const mealEntries = Object.entries(mealCounts);
      if (mealEntries.length > 0) {
        mealEntries.sort((a, b) => b[1] - a[1]);
        topSeller = `${mealEntries[0][0]} (${mealEntries[0][1]})`;
        worstSeller = `${mealEntries[mealEntries.length - 1][0]} (${mealEntries[mealEntries.length - 1][1]})`;
      }

      res.json({
        mealsSold,
        revenue,
        avgOrderValue,
        deliveryStops,
        newCustomers,
        returningCustomers,
        topSeller,
        worstSeller,
        orderCount,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ─── Stripe: create payment intent for addon charges ───────────────────────
  app.post("/api/subscribe/:token/create-payment-intent", async (req, res) => {
    try {
      const invite = await resolveInviteForSelection(req.params.token);
      if (!invite) return res.status(404).json({ message: "Invitation not found" });

      const { amountPence, description, items } = req.body;
      if (!amountPence || amountPence < 50) {
        return res.status(400).json({ message: "Amount must be at least 50p" });
      }

      const stripe = await getUncachableStripeClient(await getActiveStripeSecretKey());
      const paymentIntent = await stripe.paymentIntents.create({
        amount: amountPence,
        currency: "gbp",
        description: description || `Add-on/extra meals for ${invite.customerName}`,
        metadata: {
          inviteId: String(invite.id),
          customerName: invite.customerName,
          customerEmail: invite.customerEmail,
          items: JSON.stringify(items || []),
        },
        receipt_email: invite.customerEmail || undefined,
      });

      await storage.updateSubscriptionInvitePayment(invite.id, {
        stripePaymentIntentId: paymentIntent.id,
        addonAmountPence: amountPence,
        addonPaid: false,
      });

      res.json({ clientSecret: paymentIntent.client_secret });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ─── Stripe: confirm payment completed (called after redirect) ──────────────
  app.post("/api/subscribe/:token/confirm-payment", async (req, res) => {
    try {
      const invite = await resolveInviteForSelection(req.params.token);
      if (!invite) return res.status(404).json({ message: "Invitation not found" });

      const { paymentIntentId } = req.body;
      if (!paymentIntentId) return res.status(400).json({ message: "paymentIntentId required" });

      const stripe = await getUncachableStripeClient(await getActiveStripeSecretKey());
      const pi = await stripe.paymentIntents.retrieve(paymentIntentId);

      if (pi.status === "succeeded") {
        await storage.updateSubscriptionInvitePayment(invite.id, { addonPaid: true });
        res.json({ success: true, status: "succeeded" });
      } else {
        res.json({ success: false, status: pi.status });
      }
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ─── Stripe: admin create checkout session and send payment link via email ──
  app.post("/api/subscription-invites/:id/send-payment-link", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const invite = await storage.getSubscriptionInviteById(id);
      if (!invite) return res.status(404).json({ message: "Invite not found" });

      const { overrideEmail } = req.body;
      let { amountPence, items } = req.body as { amountPence?: number; items?: any[] };

      if (!amountPence || amountPence < 50) {
        const allProducts = await storage.getProducts();
        const productPriceByName = new Map<string, number>();
        for (const p of allProducts) {
          productPriceByName.set(p.name.toLowerCase(), parseFloat(p.price || "0"));
        }
        const STANDARD_PRICE = 7.75;
        const selections = await storage.getSubscriptionSelections(invite.id);
        const extraItems: Array<{ name: string; pricePence: number; quantity: number }> = [];
        for (const sel of selections) {
          const price = productPriceByName.get(sel.productName.toLowerCase());
          if (price !== undefined && price !== STANDARD_PRICE) {
            extraItems.push({ name: sel.productName, pricePence: Math.round(price * 100), quantity: sel.quantity });
          }
        }
        amountPence = extraItems.reduce((sum, i) => sum + i.pricePence * i.quantity, 0);
        items = extraItems;
        if (!amountPence || amountPence < 50) {
          return res.status(400).json({ message: "No chargeable add-ons found for this invite" });
        }
      }

      const stripeKey = await getActiveStripeSecretKey();
      if (!stripeKey) {
        return res.status(400).json({ message: "No Stripe API key configured. Add your Stripe keys in Settings → Stripe Payments." });
      }

      const baseUrl = await getPortalBaseUrl();
      const stripe = await getUncachableStripeClient(stripeKey);

      const lineItems = Array.isArray(items) && items.length > 0
        ? items.map((item: any) => ({
            price_data: {
              currency: "gbp",
              unit_amount: Math.round(item.pricePence),
              product_data: { name: item.name },
            },
            quantity: item.quantity,
          }))
        : [{
            price_data: {
              currency: "gbp",
              unit_amount: amountPence,
              product_data: { name: `Add-ons / Extra meals – ${invite.customerName}` },
            },
            quantity: 1,
          }];

      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: lineItems,
        mode: "payment",
        customer_email: invite.customerEmail || undefined,
        success_url: `${baseUrl}/subscribe/${invite.token}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/subscribe/${invite.token}`,
        metadata: {
          inviteId: String(invite.id),
          customerName: invite.customerName,
        },
      });

      await storage.updateSubscriptionInvitePayment(invite.id, {
        addonAmountPence: amountPence,
        addonPaid: false,
        addonPaymentToken: session.id,
      });

      const toEmail = overrideEmail?.trim() || invite.customerEmail;
      if (toEmail) {
        const transporter = await getSmtpTransporter();
        const fromEmail = await getSmtpFromEmail();
        if (transporter && fromEmail) {
          const firstName = invite.customerName.split(" ")[0];
          const amountFormatted = `£${(amountPence / 100).toFixed(2)}`;
          const itemsList = Array.isArray(items) && items.length > 0
            ? items.map((i: any) => `<li>${i.name} ×${i.quantity} — £${(i.pricePence / 100 * i.quantity).toFixed(2)}</li>`).join("")
            : "";
          await transporter.sendMail({
            from: fromEmail,
            to: toEmail,
            subject: `Payment required for your add-ons – Simple Kitchen Prep`,
            html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
              <h2 style="color: #059669;">Hi ${firstName},</h2>
              <p>You have selected some extra meals or add-ons that require payment of <strong>${amountFormatted}</strong>.</p>
              ${itemsList ? `<ul style="margin: 16px 0;">${itemsList}</ul>` : ""}
              <p>Please click the button below to complete your payment securely via Stripe:</p>
              <a href="${session.url}" style="display:inline-block;background:#059669;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold;margin:12px 0;">Pay ${amountFormatted} Now</a>
              <p style="color:#6b7280;font-size:13px;margin-top:24px;">If you have any questions, please reply to this email.</p>
            </div>`,
          });
        }
      }

      res.json({ success: true, checkoutUrl: session.url, to: toEmail });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ─── Stripe: preview recalculated payment for an invite (no side effects) ───
  app.get("/api/subscription-invites/:id/regenerate-payment-preview", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const invite = await storage.getSubscriptionInviteById(id);
      if (!invite) return res.status(404).json({ message: "Invite not found" });

      const allProducts = await storage.getProducts();
      const productPriceMap: Record<string, number> = {};
      for (const p of allProducts) productPriceMap[p.name] = parseFloat(p.price || "0");

      const OAT_PAT = /oat/i;
      const SOUP_PAT = /soup/i;
      const STANDARD_PRICE = 7.75;
      const SPECIAL_PRICE = 9.75;
      const isSpecial = (name: string, price: number) =>
        Math.abs(price - SPECIAL_PRICE) < 0.01 && !OAT_PAT.test(name) && !SOUP_PAT.test(name);

      const selections = await storage.getSubscriptionSelections(invite.id);
      const lineItems: Array<{ name: string; pricePence: number; quantity: number; reason: string }> = [];
      let newAmountPence = 0;

      const isSaturday = !(invite as any).isTuesday;

      for (const sel of selections) {
        const price = productPriceMap[sel.productName] ?? 0;
        if (Math.abs(price - STANDARD_PRICE) < 0.01) continue; // regular meal, no charge

        if (isSaturday && isSpecial(sel.productName, price)) {
          // Special within quota: charge surcharge only
          const surchargePence = Math.round((price - STANDARD_PRICE) * 100);
          newAmountPence += surchargePence * sel.quantity;
          lineItems.push({
            name: `${sel.productName} (premium surcharge)`,
            pricePence: surchargePence,
            quantity: sel.quantity,
            reason: `£${price.toFixed(2)} meal − £${STANDARD_PRICE.toFixed(2)} base = £${(price - STANDARD_PRICE).toFixed(2)} each`,
          });
        } else if (price > 0) {
          // Extras (oats, soups, other non-standard): full price
          const pricePence = Math.round(price * 100);
          newAmountPence += pricePence * sel.quantity;
          lineItems.push({
            name: sel.productName,
            pricePence,
            quantity: sel.quantity,
            reason: `Add-on at full price`,
          });
        }
      }

      res.json({
        oldAmountPence: (invite as any).addonAmountPence ?? 0,
        newAmountPence,
        lineItems,
        hasExistingSession: !!((invite as any).addonPaymentToken),
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ─── Stripe: cancel old session and issue corrected payment session ─────────
  app.post("/api/subscription-invites/:id/regenerate-payment", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const invite = await storage.getSubscriptionInviteById(id);
      if (!invite) return res.status(404).json({ message: "Invite not found" });

      const allProducts = await storage.getProducts();
      const productPriceMap: Record<string, number> = {};
      for (const p of allProducts) productPriceMap[p.name] = parseFloat(p.price || "0");

      const OAT_PAT = /oat/i;
      const SOUP_PAT = /soup/i;
      const STANDARD_PRICE = 7.75;
      const SPECIAL_PRICE = 9.75;
      const isSpecial = (name: string, price: number) =>
        Math.abs(price - SPECIAL_PRICE) < 0.01 && !OAT_PAT.test(name) && !SOUP_PAT.test(name);

      const selections = await storage.getSubscriptionSelections(invite.id);
      const lineItems: Array<{ name: string; pricePence: number; quantity: number }> = [];
      let newAmountPence = 0;
      const isSaturday = !(invite as any).isTuesday;

      for (const sel of selections) {
        const price = productPriceMap[sel.productName] ?? 0;
        if (Math.abs(price - STANDARD_PRICE) < 0.01) continue;

        if (isSaturday && isSpecial(sel.productName, price)) {
          const surchargePence = Math.round((price - STANDARD_PRICE) * 100);
          newAmountPence += surchargePence * sel.quantity;
          lineItems.push({ name: `${sel.productName} (premium surcharge)`, pricePence: surchargePence, quantity: sel.quantity });
        } else if (price > 0) {
          const pricePence = Math.round(price * 100);
          newAmountPence += pricePence * sel.quantity;
          lineItems.push({ name: sel.productName, pricePence, quantity: sel.quantity });
        }
      }

      if (newAmountPence < 50) {
        return res.status(400).json({ message: "Recalculated amount is below 50p — no payment needed." });
      }

      const stripeKey = await getActiveStripeSecretKey();
      if (!stripeKey) return res.status(400).json({ message: "No Stripe API key configured." });

      const stripe = await getUncachableStripeClient(stripeKey);

      // Expire the old session if there is one
      const oldToken = (invite as any).addonPaymentToken;
      if (oldToken) {
        try { await stripe.checkout.sessions.expire(oldToken); } catch (_) { /* already expired/paid – ignore */ }
      }

      const baseUrl = await getPortalBaseUrl();
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: lineItems.map(item => ({
          price_data: { currency: "gbp", unit_amount: item.pricePence, product_data: { name: item.name } },
          quantity: item.quantity,
        })),
        mode: "payment",
        customer_email: invite.customerEmail || undefined,
        success_url: `${baseUrl}/subscribe/${invite.token}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/subscribe/${invite.token}`,
        metadata: { inviteId: String(invite.id), customerName: invite.customerName },
      });

      await storage.updateSubscriptionInvitePayment(invite.id, {
        addonAmountPence: newAmountPence,
        addonPaid: false,
        addonPaymentToken: session.id,
      });

      // Email the customer the corrected payment link
      const toEmail = invite.customerEmail;
      if (toEmail) {
        const transporter = await getSmtpTransporter();
        const fromEmail = await getSmtpFromEmail();
        if (transporter && fromEmail) {
          const firstName = invite.customerName.split(" ")[0];
          const amountFormatted = `£${(newAmountPence / 100).toFixed(2)}`;
          const itemsList = lineItems.map(i => `<li>${i.name} ×${i.quantity} — £${((i.pricePence * i.quantity) / 100).toFixed(2)}</li>`).join("");
          await transporter.sendMail({
            from: fromEmail,
            to: toEmail,
            subject: `Updated payment link for your add-ons – Simple Kitchen Prep`,
            html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;">
              <h2 style="color:#059669;">Hi ${firstName},</h2>
              <p>We've updated your payment for this week's extras to <strong>${amountFormatted}</strong>.</p>
              <ul style="margin:16px 0;">${itemsList}</ul>
              <p>Please click the button below to complete your payment securely:</p>
              <a href="${session.url}" style="display:inline-block;background:#059669;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold;margin:12px 0;">Pay ${amountFormatted} Now</a>
              <p style="color:#6b7280;font-size:13px;margin-top:24px;">If you have any questions, please reply to this email.</p>
            </div>`,
          });
        }
      }

      res.json({ success: true, oldAmountPence: (invite as any).addonAmountPence ?? 0, newAmountPence, checkoutUrl: session.url, to: toEmail });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ─── Stripe: verify checkout session paid (used by success redirect page) ──
  app.get("/api/stripe/session-status", async (req, res) => {
    try {
      const sessionId = req.query.session_id as string;
      if (!sessionId) return res.status(400).json({ message: "session_id required" });
      const stripe = await getUncachableStripeClient(await getActiveStripeSecretKey());
      const session = await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ["line_items"],
      });

      if (session.payment_status === "paid") {
        const inviteId = session.metadata?.inviteId ? parseInt(session.metadata.inviteId) : null;
        if (inviteId) {
          const invite = await storage.getSubscriptionInviteById(inviteId);
          const alreadyPaid = invite?.addonPaid === true;

          await storage.updateSubscriptionInvitePayment(inviteId, { addonPaid: true });

          // Send receipt email once, on first confirmation
          if (!alreadyPaid && invite) {
            try {
              const transporter = await getSmtpTransporter();
              const fromEmail = await getSmtpFromEmail();

              if (transporter && fromEmail && invite.customerEmail) {
                const firstName = invite.customerName.split(" ")[0];
                const amountTotal = session.amount_total ?? 0;
                const amountFormatted = `£${(amountTotal / 100).toFixed(2)}`;
                const lineItems = (session.line_items?.data ?? []) as Array<{ description?: string | null; quantity?: number | null; amount_total?: number | null }>;

                const itemRows = lineItems.length > 0
                  ? lineItems.map(li => {
                      const desc = li.description ?? "Add-on";
                      const qty = li.quantity ?? 1;
                      const lineTotal = `£${((li.amount_total ?? 0) / 100).toFixed(2)}`;
                      return `<tr>
                        <td style="padding:6px 12px;border-bottom:1px solid #eee;">${desc}</td>
                        <td style="padding:6px 12px;border-bottom:1px solid #eee;text-align:center;">${qty}</td>
                        <td style="padding:6px 12px;border-bottom:1px solid #eee;text-align:right;">${lineTotal}</td>
                      </tr>`;
                    }).join("")
                  : `<tr><td colspan="3" style="padding:6px 12px;">Add-on extras</td></tr>`;

                const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;color:#333;">
  <h2 style="color:#059669;">Payment Receipt – Simple Kitchen Prep</h2>
  <p>Hi ${firstName},</p>
  <p>Thank you for your payment! Here's your receipt for your add-on extras this week.</p>
  <table style="width:100%;border-collapse:collapse;margin:20px 0;">
    <thead>
      <tr style="background:#f3f4f6;">
        <th style="padding:8px 12px;text-align:left;">Item</th>
        <th style="padding:8px 12px;text-align:center;">Qty</th>
        <th style="padding:8px 12px;text-align:right;">Amount</th>
      </tr>
    </thead>
    <tbody>${itemRows}</tbody>
    <tfoot>
      <tr>
        <td colspan="2" style="padding:8px 12px;font-weight:bold;text-align:right;">Total paid:</td>
        <td style="padding:8px 12px;font-weight:bold;text-align:right;">${amountFormatted}</td>
      </tr>
    </tfoot>
  </table>
  <p style="color:#6b7280;font-size:13px;">Your meals will be ready for collection/delivery as usual this week. If you have any questions, just reply to this email.</p>
  <p style="color:#6b7280;font-size:13px;">— Simple Kitchen Prep</p>
</div>`;

                await transporter.sendMail({
                  from: fromEmail,
                  to: invite.customerEmail,
                  subject: `Payment confirmed – ${amountFormatted} – Simple Kitchen Prep`,
                  html,
                });
                log(`Receipt email sent to ${invite.customerEmail} for invite ${inviteId}`, "stripe");
              }
            } catch (emailErr: any) {
              log(`Receipt email failed for invite ${inviteId}: ${emailErr.message}`, "stripe");
            }
          }
        }
      }

      res.json({
        status: session.payment_status,
        customerEmail: session.customer_email,
        customerName: session.metadata?.customerName,
        amountTotal: session.amount_total,
        lineItems: session.line_items,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ── Addon Order Links ──────────────────────────────────────────────────────
  // Admin creates a one-time payment link to append extra items to an existing order.

  app.post("/api/orders/:id/addon-link", async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ message: "Unauthorized" });
    try {
      const orderId = parseInt(req.params.id);
      const order = await storage.getOrder(orderId);
      if (!order) return res.status(404).json({ message: "Order not found" });
      const token = crypto.randomBytes(24).toString("hex");
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
      await storage.createAddonLink(token, orderId, expiresAt);
      const baseUrl = await getPortalBaseUrl();
      res.json({ url: `${baseUrl}/addon/${token}` });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/addon/:token", async (req, res) => {
    try {
      const link = await storage.getAddonLink(req.params.token);
      if (!link) return res.status(404).json({ message: "Link not found" });
      if (new Date() > new Date(link.expiresAt)) return res.status(410).json({ message: "Link has expired" });
      if (link.completedAt) return res.status(410).json({ message: "This link has already been used" });
      const order = await storage.getOrder(link.orderId);
      if (!order) return res.status(404).json({ message: "Order not found" });
      // Return only validity info — no order details until email is verified
      res.json({
        valid: true,
        expiresAt: link.expiresAt,
        requiresEmail: !!order.customerEmail,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/addon/:token/verify", async (req, res) => {
    try {
      const link = await storage.getAddonLink(req.params.token);
      if (!link) return res.status(404).json({ message: "Link not found" });
      if (new Date() > new Date(link.expiresAt)) return res.status(410).json({ message: "Link has expired" });
      if (link.completedAt) return res.status(410).json({ message: "This link has already been used" });
      const order = await storage.getOrder(link.orderId);
      if (!order) return res.status(404).json({ message: "Order not found" });

      // Validate email if the order has one on record
      if (order.customerEmail) {
        const submitted = (req.body.email || "").trim().toLowerCase();
        const expected = order.customerEmail.trim().toLowerCase();
        if (submitted !== expected) {
          return res.status(403).json({ message: "Email address doesn't match our records" });
        }
      }

      const items = await storage.getOrderItems(link.orderId);
      const { categoryName } = await getCurrentWeekInfo();
      const allProducts = await storage.getProducts();
      const weekProducts = allProducts.filter(p => p.category === categoryName);
      const SKIP_PAT = /subscription|add delivery|meal sub/i;
      const availableProducts = (weekProducts.length > 0 ? weekProducts : allProducts)
        .filter(p => !SKIP_PAT.test(p.name) && parseFloat(p.price ?? "0") > 0);
      res.json({
        order: {
          id: order.id,
          customerName: order.customerName,
          orderDate: order.orderDate,
          items: items.filter(i => !i.portalAdded),
        },
        products: availableProducts,
        expiresAt: link.expiresAt,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/addon/:token/checkout", async (req, res) => {
    try {
      const link = await storage.getAddonLink(req.params.token);
      if (!link) return res.status(404).json({ message: "Link not found" });
      if (new Date() > new Date(link.expiresAt)) return res.status(410).json({ message: "Link has expired" });
      if (link.completedAt) return res.status(410).json({ message: "This link has already been used" });

      const { items } = req.body as { items: Array<{ productId: number; quantity: number }> };
      if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ message: "No items selected" });

      const allProducts = await storage.getProducts();
      const lineItems: Array<{ productId: number; productName: string; quantity: number; price: string; pricePence: number }> = [];
      for (const sel of items) {
        const product = allProducts.find(p => p.id === sel.productId);
        if (!product) return res.status(400).json({ message: `Product ${sel.productId} not found` });
        if (sel.quantity < 1) continue;
        const pricePence = Math.round(parseFloat(product.price ?? "0") * 100);
        lineItems.push({ productId: product.id, productName: product.name, quantity: sel.quantity, price: product.price ?? "0", pricePence });
      }
      if (lineItems.length === 0) return res.status(400).json({ message: "No valid items" });

      const order = await storage.getOrder(link.orderId);
      const pendingJson = JSON.stringify(lineItems);
      await storage.updateAddonLink(link.token, { pendingItems: pendingJson });

      const baseUrl = await getPortalBaseUrl();
      const stripe = await getUncachableStripeClient(await getActiveStripeSecretKey());
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: lineItems.map(i => ({
          price_data: { currency: "gbp", unit_amount: i.pricePence, product_data: { name: i.productName } },
          quantity: i.quantity,
        })),
        mode: "payment",
        customer_email: order?.customerEmail ?? undefined,
        success_url: `${baseUrl}/addon/${link.token}/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/addon/${link.token}`,
        metadata: { orderId: String(link.orderId), addonToken: link.token },
      });
      await storage.updateAddonLink(link.token, { stripeSessionId: session.id, pendingItems: pendingJson });
      res.json({ checkoutUrl: session.url });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  async function sendAddonReceiptEmail(orderId: number, items: Array<{ productName: string; quantity: number; price: string }>) {
    try {
      const order = await storage.getOrder(orderId);
      if (!order?.customerEmail) return;
      const transporter = await getSmtpTransporter();
      const fromEmail = await getSmtpFromEmail();
      if (!transporter || !fromEmail) return;
      const firstName = order.customerName.split(" ")[0];
      const total = items.reduce((s, i) => s + parseFloat(i.price), 0);
      const itemRows = items.map(i =>
        `<tr>
          <td style="padding:6px 12px;border-bottom:1px solid #eee;">${i.productName}</td>
          <td style="padding:6px 12px;border-bottom:1px solid #eee;text-align:center;">${i.quantity}</td>
          <td style="padding:6px 12px;border-bottom:1px solid #eee;text-align:right;">£${parseFloat(i.price).toFixed(2)}</td>
        </tr>`
      ).join("");
      const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;color:#333;">
  <h2 style="color:#059669;">Payment Receipt – Simple Kitchen Prep</h2>
  <p>Hi ${firstName},</p>
  <p>Thank you for your payment! Here's your receipt for your add-on extras this week.</p>
  <table style="width:100%;border-collapse:collapse;margin:20px 0;">
    <thead>
      <tr style="background:#f3f4f6;">
        <th style="padding:8px 12px;text-align:left;">Item</th>
        <th style="padding:8px 12px;text-align:center;">Qty</th>
        <th style="padding:8px 12px;text-align:right;">Amount</th>
      </tr>
    </thead>
    <tbody>${itemRows}</tbody>
    <tfoot>
      <tr>
        <td colspan="2" style="padding:8px 12px;font-weight:bold;text-align:right;">Total paid:</td>
        <td style="padding:8px 12px;font-weight:bold;text-align:right;">£${total.toFixed(2)}</td>
      </tr>
    </tfoot>
  </table>
  <p style="color:#6b7280;font-size:13px;">Your meals will be ready for collection/delivery as usual this week. If you have any questions, just reply to this email.</p>
  <p style="color:#6b7280;font-size:13px;">— Simple Kitchen Prep</p>
</div>`;
      await transporter.sendMail({
        from: fromEmail,
        to: order.customerEmail,
        subject: `Payment receipt – £${total.toFixed(2)} – Simple Kitchen Prep`,
        html,
      });
      log(`Receipt email sent to ${order.customerEmail} for order ${orderId}`, "addon");
    } catch (e: any) {
      log(`Receipt email failed for order ${orderId}: ${e.message}`, "addon");
    }
  }

  app.get("/api/addon/:token/success", async (req, res) => {
    try {
      const link = await storage.getAddonLink(req.params.token);
      if (!link) return res.status(404).json({ message: "Link not found" });
      if (link.completedAt) return res.json({ alreadyCompleted: true });

      const sessionId = req.query.session_id as string;
      if (!sessionId || link.stripeSessionId !== sessionId) {
        return res.status(400).json({ message: "Invalid session" });
      }

      const stripe = await getUncachableStripeClient(await getActiveStripeSecretKey());
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      if (session.payment_status !== "paid") return res.status(402).json({ message: "Payment not completed" });

      const pendingItems: Array<{ productId: number; productName: string; quantity: number; price: string }> =
        JSON.parse(link.pendingItems ?? "[]");

      const insertedItems: Array<{ productName: string; quantity: number; price: string }> = [];
      for (const item of pendingItems) {
        const lineTotal = String(parseFloat(item.price) * item.quantity);
        await storage.createOrderItem({
          orderId: link.orderId,
          productId: item.productId,
          productName: item.productName,
          quantity: item.quantity,
          price: lineTotal,
          portalAdded: true,
        });
        insertedItems.push({ productName: item.productName, quantity: item.quantity, price: lineTotal });
      }

      await storage.updateAddonLink(link.token, { completedAt: new Date() });
      sendAddonReceiptEmail(link.orderId, insertedItems);
      res.json({ success: true, orderId: link.orderId });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ─── Admin: reprocess a pending (paid but unprocessed) addon link ───────────
  app.post("/api/orders/:id/addon-link/reprocess", async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ message: "Unauthorized" });
    try {
      const orderId = parseInt(req.params.id);
      const link = await storage.getAddonLinkByOrderId(orderId);
      if (!link) return res.status(404).json({ message: "No addon link found for this order" });
      if (link.completedAt) return res.status(409).json({ message: "Already processed" });
      if (!link.stripeSessionId) return res.status(400).json({ message: "No Stripe session on this link" });

      const stripe = await getUncachableStripeClient(await getActiveStripeSecretKey());
      const session = await stripe.checkout.sessions.retrieve(link.stripeSessionId);
      if (session.payment_status !== "paid") return res.status(402).json({ message: "Stripe payment not confirmed" });

      const pendingItems: Array<{ productId: number; productName: string; quantity: number; price: string }> =
        JSON.parse(link.pendingItems ?? "[]");
      const insertedItems: Array<{ productName: string; quantity: number; price: string }> = [];
      for (const item of pendingItems) {
        const lineTotal = String(parseFloat(item.price) * item.quantity);
        await storage.createOrderItem({
          orderId: link.orderId,
          productId: item.productId,
          productName: item.productName,
          quantity: item.quantity,
          price: lineTotal,
          portalAdded: true,
        });
        insertedItems.push({ productName: item.productName, quantity: item.quantity, price: lineTotal });
      }
      await storage.updateAddonLink(link.token, { completedAt: new Date() });
      log(`Admin reprocessed addon link ${link.token} for order ${orderId} — ${pendingItems.length} items added`, "addon");
      sendAddonReceiptEmail(orderId, insertedItems);
      res.json({ ok: true, itemsAdded: pendingItems.length });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ─── Addon receipt (email + PDF) ────────────────────────────────────────────
  async function buildAddonReceiptData(orderId: number) {
    const order = await storage.getOrder(orderId);
    if (!order) return null;
    const allItems = await storage.getOrderItems(orderId);
    const addonItems = allItems.filter(i => i.portalAdded);
    const total = addonItems.reduce((s, i) => s + parseFloat(i.price ?? "0"), 0);
    return { order, addonItems, total };
  }

  app.post("/api/orders/:id/addon-receipt/email", async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ message: "Unauthorized" });
    try {
      const orderId = parseInt(req.params.id);
      const data = await buildAddonReceiptData(orderId);
      if (!data) return res.status(404).json({ message: "Order not found" });
      const { order, addonItems, total } = data;
      if (!order.customerEmail) return res.status(400).json({ message: "No email address on this order" });
      if (addonItems.length === 0) return res.status(400).json({ message: "No add-on items on this order" });

      const transporter = await getSmtpTransporter();
      const fromEmail = await getSmtpFromEmail();
      if (!transporter || !fromEmail) return res.status(503).json({ message: "Email not configured" });

      const firstName = order.customerName.split(" ")[0];
      const itemRows = addonItems.map(i =>
        `<tr>
          <td style="padding:6px 12px;border-bottom:1px solid #eee;">${i.productName}</td>
          <td style="padding:6px 12px;border-bottom:1px solid #eee;text-align:center;">${i.quantity}</td>
          <td style="padding:6px 12px;border-bottom:1px solid #eee;text-align:right;">£${parseFloat(i.price ?? "0").toFixed(2)}</td>
        </tr>`
      ).join("");

      const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;color:#333;">
  <h2 style="color:#059669;">Payment Receipt – Simple Kitchen Prep</h2>
  <p>Hi ${firstName},</p>
  <p>Here is your receipt for your add-on extras this week.</p>
  <table style="width:100%;border-collapse:collapse;margin:20px 0;">
    <thead>
      <tr style="background:#f3f4f6;">
        <th style="padding:8px 12px;text-align:left;">Item</th>
        <th style="padding:8px 12px;text-align:center;">Qty</th>
        <th style="padding:8px 12px;text-align:right;">Amount</th>
      </tr>
    </thead>
    <tbody>${itemRows}</tbody>
    <tfoot>
      <tr>
        <td colspan="2" style="padding:8px 12px;font-weight:bold;text-align:right;">Total paid:</td>
        <td style="padding:8px 12px;font-weight:bold;text-align:right;">£${total.toFixed(2)}</td>
      </tr>
    </tfoot>
  </table>
  <p style="color:#6b7280;font-size:13px;">Your meals will be ready for collection/delivery as usual this week. If you have any questions, just reply to this email.</p>
  <p style="color:#6b7280;font-size:13px;">— Simple Kitchen Prep</p>
</div>`;

      await transporter.sendMail({
        from: fromEmail,
        to: order.customerEmail,
        subject: `Payment receipt – £${total.toFixed(2)} – Simple Kitchen Prep`,
        html,
      });
      res.json({ ok: true });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/orders/:id/addon-receipt/pdf", async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ message: "Unauthorized" });
    try {
      const orderId = parseInt(req.params.id);
      const data = await buildAddonReceiptData(orderId);
      if (!data) return res.status(404).json({ message: "Order not found" });
      const { order, addonItems, total } = data;
      if (addonItems.length === 0) return res.status(400).json({ message: "No add-on items on this order" });

      const doc = new PDFDocument({ size: "A4", margin: 50 });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="receipt-order-${orderId}.pdf"`);
      doc.pipe(res);

      // Header
      doc.fontSize(20).fillColor("#059669").text("Simple Kitchen Prep", { align: "left" });
      doc.fontSize(14).fillColor("#111827").text("Add-on Receipt", { align: "left" });
      doc.moveDown(0.5);
      doc.fontSize(10).fillColor("#6b7280")
        .text(`Customer: ${order.customerName}`)
        .text(`Date: ${new Date(order.orderDate).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}`)
        .text(`Order #${orderId}`);
      doc.moveDown(1);

      // Table header
      const col1 = 50, col2 = 340, col3 = 420, col4 = 500;
      doc.fontSize(10).fillColor("#374151");
      doc.rect(50, doc.y, 495, 20).fill("#f3f4f6");
      const headerY = doc.y + 5;
      doc.fillColor("#374151")
        .text("Item", col1, headerY)
        .text("Qty", col2, headerY, { width: 60, align: "right" })
        .text("Unit price", col3, headerY, { width: 60, align: "right" })
        .text("Total", col4, headerY, { width: 60, align: "right" });
      doc.moveDown(1.5);

      // Rows
      for (const item of addonItems) {
        const y = doc.y;
        const unitPrice = parseFloat(item.price ?? "0") / item.quantity;
        doc.fontSize(10).fillColor("#111827")
          .text(item.productName, col1, y, { width: 270 })
          .text(String(item.quantity), col2, y, { width: 60, align: "right" })
          .text(`£${unitPrice.toFixed(2)}`, col3, y, { width: 60, align: "right" })
          .text(`£${parseFloat(item.price ?? "0").toFixed(2)}`, col4, y, { width: 60, align: "right" });
        doc.moveDown(0.3);
        doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor("#e5e7eb").stroke();
        doc.moveDown(0.3);
      }

      // Total
      doc.moveDown(0.5);
      doc.fontSize(11).fillColor("#111827")
        .text("Total paid:", col3 - 80, doc.y, { width: 140, align: "right" })
        .text(`£${total.toFixed(2)}`, col4, doc.y - doc.currentLineHeight(), { width: 60, align: "right" });

      doc.end();
    } catch (error: any) {
      if (!res.headersSent) res.status(500).json({ message: error.message });
    }
  });

  // Clean up any duplicate woo_id rows caused by multi-instance concurrent syncs
  storage.deduplicateWooOrders().then(n => {
    if (n > 0) log(`Startup dedup: removed ${n} duplicate WooCommerce order(s)`, "sync");
  }).catch(() => {});

  startAutoSync();

  return httpServer;
}
