import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
// Libreria Web Push (RFC 8030/8291) para Deno/Supabase Edge Functions.
// IMPORTANTE para el deploy: el CLI de Supabase resuelve los imports de JSR
// automaticamente al desplegar (funciona igual que esm.sh).
import * as webpush from "jsr:@negrel/webpush@0.5.0";

// Origenes que pueden usar credenciales (cookies httpOnly).
// El sitio vive en Vercel y se sirve desde CUALQUIER alias del proyecto
// (dominio canonico, deployments y previews: distrito-streaming-vercel-<x>.vercel.app).
// No aceptamos orígenes arbitrarios: solo el listado exacto, los *.vercel.app
// de ESTE proyecto (regex estricta) y localhost para desarrollo.
const ALLOWED_ORIGINS = new Set([
  "https://distri-stream.vercel.app",
  "http://localhost:3000",
  "http://localhost:5173",
  "http://127.0.0.1:3000",
  "http://127.0.0.1:5173",
]);

// Ej: https://distrito-streaming-vercel-ashen.vercel.app (canonico),
//     https://distrito-streaming-vercel-u1vnf87fe.vercel.app (deployment).
const VERCEL_ORIGIN_RE = /^https:\/\/distrito-streaming-vercel-[a-z0-9]+\.vercel\.app$/;

function isAllowedOrigin(origin: string): boolean {
  return ALLOWED_ORIGINS.has(origin) || VERCEL_ORIGIN_RE.test(origin);
}

// Para el control CSRF de mutaciones se acepta CUALQUIER subdominio
// *.vercel.app (el proyecto se sirve desde alias, deployments y previews que
// cambian) + null (extensiones/privacidad) + localhost en cualquier puerto +
// ausencia de Origin (curl/APIs). Los orígenes web ajenos (sitios maliciosos
// NO alojados en vercel.app) siguen rechazados: con la cookie SameSite=Lax de
// primera parte, ese rechazo es defensa adicional contra CSRF.
function csrfOriginAllowed(origin: string): boolean {
  if (!origin || origin === "null") return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return /^https:\/\/[a-zA-Z0-9-]+\.vercel\.app$/.test(origin);
}

function corsHeadersFor(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  if (isAllowedOrigin(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-distrito-session",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
      "Vary": "Origin",
    };
  }
  // Sin credenciales: permitir cualquier origen (curl, integraciones, etc.)
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-distrito-session",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
  };
}

// Lee una cookie del request (la sesion viaja en `ds_token` httpOnly).
function getCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const kv = part.trim();
    const idx = kv.indexOf("=");
    if (idx > 0 && kv.slice(0, idx).trim() === name) {
      try { return decodeURIComponent(kv.slice(idx + 1)); } catch { return kv.slice(idx + 1); }
    }
  }
  return null;
}

const ALLOWED_TABLES = new Set(["products", "inventory", "orders", "reports", "topups", "ads", "settings", "profiles", "users"]);

function json(req: Request, body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeadersFor(req), "Content-Type": "application/json" },
  });
}

function error(req: Request, msg: string, status = 400) {
  return json(req, { error: msg }, status);
}

function randomCode(prefix) {
  return prefix + "-" + Math.random().toString(36).slice(2, 8).toUpperCase();
}

// ─── Rate limiting (en memoria) ───
// Nota: el estado vive por instancia de la edge function, asi que no es un
// limite global estricto entre instancias. Para proteccion total usa Redis
// (Upstash) con la IP como clave; esto ya frena el abuso masivo en la practica.
const rateLimitHits = new Map<string, number[]>();

function getClientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  const realIp = req.headers.get("x-real-ip");
  if (realIp) return realIp.trim();
  return "unknown";
}

function isRateLimited(key: string, maxAttempts: number, windowMs: number): boolean {
  const now = Date.now();
  const recent = (rateLimitHits.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length >= maxAttempts) {
    rateLimitHits.set(key, recent);
    return true;
  }
  recent.push(now);
  rateLimitHits.set(key, recent);
  // Limpieza basica para que el Map no crezca sin limite
  if (rateLimitHits.size > 5000) {
    for (const [k, times] of rateLimitHits) {
      if (now - times[times.length - 1] > 60 * 60 * 1000) rateLimitHits.delete(k);
    }
  }
  return false;
}

function rateLimited(req: Request) {
  return json(req, { error: "Demasiados intentos. Espera unos minutos y vuelve a intentar." }, 429);
}

// Error generico de base de datos: registra el detalle en los logs de la
// funcion y devuelve un mensaje generico al cliente (sin filtrar detalles
// internos ni errores crudos de Postgres/Supabase).
function adminOperationError(req: Request, failure: { code: string; message: string }) {
  if (failure.code === "P0002") return error(req, failure.message, 404);
  if (failure.code === "23514") return error(req, failure.message, 409);
  if (failure.code === "22023") return error(req, failure.message, 400);
  return dbError(req, "admin-operation", failure);
}

async function listAdminRows(supabase: any, table: string) {
  const data: any[] = [];
  const size = 500;
  for (let start = 0; ; start += size) {
    const page = await supabase.from(table).select("*")
      .order("created_at", { ascending: false }).order("id")
      .range(start, start + size - 1);
    if (page.error) return { data: null, error: page.error };
    const rows = page.data || [];
    data.push(...rows);
    if (rows.length < size) return { data, error: null };
  }
}

function dbError(req: Request, context: string, err: unknown) {
  console.error("[db:" + context + "]", err && typeof err === "object" && "message" in err ? (err as any).message : String(err));
  return error(req, "No se pudo completar la operacion. Intenta de nuevo.", 400);
}

// Estadisticas reales de referidos del usuario logueado (para su panel QR).
// count = personas que se registraron con su link; sales = compras de esas
// personas; earned = total de comisiones cobradas por sus ventas.
async function referralStatsQuery(supabase: any, userId: string) {
  const base = { count: 0, sales: 0, earned: 0 };
  try {
    const { data: refs } = await supabase.from("profiles").select("id").eq("referrer_id", userId);
    const ids = (refs || []).map((r: any) => r.id);
    base.count = ids.length;
    if (ids.length) {
      const { count } = await supabase.from("orders")
        .select("id", { count: "exact", head: true })
        .in("user_id", ids);
      base.sales = count ?? 0;
    }
    const { data: comm } = await supabase.from("balance_adjustments")
      .select("amount")
      .eq("user_id", userId)
      .ilike("reason", "Comisión por referido%");
    base.earned = (comm || []).reduce((s: number, c: any) => s + Number(c.amount || 0), 0);
  } catch (e) {
    console.error("[referral] stats fallaron:", e);
  }
  return base;
}

// ── REFERIDOS ────────────────────────────────────────────────────────────
// Nivel del referidor segun sus referidos directos (misma escala que anuncia
// la UI: Bronce 5%, Plata 10%, Oro 15%, Diamante 20%).
function referralTier(directCount: number) {
  if (directCount >= 20) return { name: "Diamante", rate: 0.2 };
  if (directCount >= 10) return { name: "Oro", rate: 0.15 };
  if (directCount >= 5) return { name: "Plata", rate: 0.1 };
  return { name: "Bronce", rate: 0.05 };
}

// Abona al referidor su comision por la venta de un referido directo.
// Nunca lanza: una falla aqui no debe cancelar la venta del comprador.
async function creditReferralCommission(
  supabase: any,
  referrerId: string,
  orderTotal: number,
  orderId: string | null,
  buyerName: string
) {
  try {
    if (!referrerId || referrerId === "") return;
    const { data: ref } = await supabase.from("profiles")
      .select("id, name, balance, status")
      .eq("id", referrerId)
      .maybeSingle();
    if (!ref || ["Bloqueado", "Inactivo", "Suspendido"].includes(ref.status)) return;
    const { count } = await supabase.from("profiles")
      .select("id", { count: "exact", head: true })
      .eq("referrer_id", referrerId);
    const tier = referralTier(count ?? 0);
    const commission = Math.round(Number(orderTotal || 0) * tier.rate);
    if (commission <= 0) return;
    const newBal = Number(ref.balance || 0) + commission;
    await supabase.from("profiles").update({ balance: newBal }).eq("id", referrerId);
    // Ledger: aparece en el historial de movimientos del referidor
    await supabase.from("balance_adjustments").insert({
      user_id: referrerId,
      amount: commission,
      reason: `Comisión por referido · venta de ${String(buyerName || "").slice(0, 40)}`,
      created_by: null,
    });
    await audit(supabase, referrerId, "referral_commission", "orders", orderId, {
      order_id: orderId,
      amount: commission,
      rate: tier.rate,
      tier: tier.name,
      buyer_name: buyerName,
    });
    firePush(pushToUsers(supabase, [referrerId], {
      title: "🎁 ¡Ganaste una comisión!",
      body: `Te ganaste $${commission.toLocaleString("es-CO")} (${tier.name} ${Math.round(tier.rate * 100)}%) por la venta a ${String(buyerName || "tu referido").slice(0, 30)}.`,
      tag: "referral-commission",
      view: "history",
    }));
  } catch (e) {
    console.error("[referral] comision fallo:", e);
  }
}

// Sincroniza products.stock con el conteo REAL de cuentas Disponibles del
// inventario. products.stock es lo que la tienda muestra y /buy valida, así que
// debe reflejar siempre cuántas cuentas hay listas para entregar. Se invoca tras
// cada alta/edición/baja de inventario (nunca rompe la operación principal).
async function syncProductStock(supabase: any, productId: string | null | undefined) {
  if (!productId) return;
  try {
    const { count } = await supabase
      .from("inventory")
      .select("id", { count: "exact", head: true })
      .eq("product_id", productId)
      .eq("status", "Disponible");
    await supabase.from("products").update({ stock: count ?? 0 }).eq("id", productId);
  } catch (_) {
    // Best-effort: si falla, /buy igual reclama contra el inventario real
  }
}

async function audit(supabase: any, userId: string, action: string, tableName: string, recordId: string | null, details: any = null) {
  try {
    await supabase.from("audit_log").insert({
      user_id: userId,
      action,
      table_name: tableName,
      record_id: recordId ? String(recordId) : null,
      details: details || null,
    });
  } catch (_) {
    // La auditoria no debe romper la operacion principal
  }
}

// ─── Notificaciones push (Web Push, RFC 8030/8291) ───
// Claves VAPID en secrets de la funcion: VAPID_PUBLIC_JWK / VAPID_PRIVATE_JWK
// (JWK JSON generadas con la herramienta de la carpeta supabase/) y
// VAPID_SUBJECT (mailto de contacto). Si faltan, la API sigue funcionando y
// solo se desactiva el envío (sin romper nada).
let _pushApp: Awaited<ReturnType<typeof webpush.ApplicationServer.new>> | null = null;
let _pushAppKey: string | null = null;
let _pushInitError: string | null = null;

async function pushInit() {
  if (_pushApp) return _pushApp;
  const pub = Deno.env.get("VAPID_PUBLIC_JWK");
  const priv = Deno.env.get("VAPID_PRIVATE_JWK");
  if (!pub || !priv) {
    _pushInitError = "VAPID keys no configuradas (VAPID_PUBLIC_JWK/VAPID_PRIVATE_JWK)";
    console.warn("[push]", _pushInitError);
    return null;
  }
  try {
    const vapidKeys = await webpush.importVapidKeys(
      { publicKey: JSON.parse(pub), privateKey: JSON.parse(priv) },
      { extractable: false }
    );
    _pushApp = await webpush.ApplicationServer.new({
      vapidKeys,
      contactInformation: Deno.env.get("VAPID_SUBJECT") || "mailto:admin@distrito.com",
    });
    _pushAppKey = await webpush.exportApplicationServerKey(vapidKeys);
    console.log("[push] Web Push listo (VAPID ok)");
    return _pushApp;
  } catch (e) {
    _pushInitError = e && (e as any).message ? String((e as any).message) : String(e);
    console.error("[push] init fallo:", e);
    return null;
  }
}

// Lanza un push en segundo plano. En Supabase Edge Runtime hay que usar
// EdgeRuntime.waitUntil para que el envío no se cancele al responder la petición.
function firePush(promise: Promise<void>) {
  try {
    const rt = (globalThis as any).EdgeRuntime;
    if (rt && typeof rt.waitUntil === "function") rt.waitUntil(promise);
    else promise.catch(() => {});
  } catch { promise.catch(() => {}); }
}

// Envia una notificacion push a TODAS las suscripciones de una lista de usuarios.
// Fire-and-forget: nunca debe romper ni ralentizar la operacion principal.
async function pushToUsers(supabase: any, userIds: string[], payload: { title: string; body: string; icon?: string; tag?: string; view?: string }) {
  try {
    const app = await pushInit();
    if (!app || !userIds.length) return;
    const { data: subs } = await supabase
      .from("push_subscriptions")
      .select("id, endpoint, p256dh, auth")
      .in("user_id", userIds);
    if (!subs || !subs.length) return;
    const body = JSON.stringify(payload);
    for (const s of subs) {
      try {
        const sub = app.subscribe({
          endpoint: s.endpoint,
          keys: { p256dh: s.p256dh, auth: s.auth },
        } as any);
        await sub.pushTextMessage(body, { ttl: 60 * 60 * 24, urgency: webpush.Urgency.High });
      } catch (e: any) {
        // 404/410 = suscripcion muerta: limpiarla para no reintentar siempre
        if (e && typeof e.isGone === "function") {
          try { await supabase.from("push_subscriptions").delete().eq("id", s.id); } catch (_) {}
        }
      }
    }
  } catch (e) {
    console.error("[push] pushToUsers fallo:", e);
  }
}

async function pushToAdmins(supabase: any, payload: { title: string; body: string; icon?: string; tag?: string; view?: string }) {
  try {
    const { data: admins } = await supabase.from("profiles").select("id").eq("role", "Administrador");
    if (!admins || !admins.length) return;
    await pushToUsers(supabase, admins.map((a: any) => a.id), payload);
  } catch (_) {}
}

Deno.serve(async (req) => {
  try {
  const url = new URL(req.url);
  let segs = url.pathname.split("/").filter(Boolean);
  if (segs[0] === "functions" && segs[1] === "v1") segs = segs.slice(3);
  else if (segs[0] === "distrito-api") segs = segs.slice(1);
  let path = segs.join("/");
  const method = req.method;

  if (method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeadersFor(req) });
  // CSRF: con cookies, solo aceptamos mutaciones desde origenes conocidos.
  // Los navegadores siempre envian Origin en POST cross-site; curl/APIs no lo
  // envian y se permiten (no llevan cookies de navegador). La cookie de sesion
  // ahora es de primera parte (SameSite=Lax, dominio del sitio via proxy /api),
  // asi que el bloqueo por Origin es defensa adicional, no la unica barrera.
  // Se tolera Origin "null" (alguna extension/privacidad/navegador lo envia) y
  // localhost en cualquier puerto (desarrollo); los origenes web extranos
  // (ej. un sitio malicioso) siguen rechazados.
  if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    const origin = req.headers.get("origin") || "";
    if (!csrfOriginAllowed(origin)) {
      console.warn("[csrf] origen no permitido:", origin);
      return error(req, "Origen no permitido", 403);
    }
  }
  if (path === "health" && method === "GET") return json(req, { ok: true }, 200);

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL"),
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { autoRefreshToken: false, persistSession: false } }
  );
  // Cliente SOLO para autenticacion (signInWithPassword). Al hacer sign-in,
  // supabase-js cambia el JWT del cliente a la sesion del usuario y las
  // consultas siguientes corren como role `authenticated`, que con RLS
  // endurecido (sin policies en profiles) devuelve 0 filas y rompia el login.
  // Mantener el sign-in en un cliente aparte deja `supabase` siempre con la
  // service_role key (bypass RLS) para las lecturas/escrituras de datos.
  const authSupabase = createClient(
    Deno.env.get("SUPABASE_URL"),
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { autoRefreshToken: false, persistSession: false } }
  );

  // Sesion: cabecera x-distrito-session (compatibilidad) o cookie httpOnly ds_token
  const token = req.headers.get("x-distrito-session") || getCookie(req, "ds_token") || "";
  let authUser = null;
  if (token) {
    const { data: au, error: auErr } = await supabase.auth.getUser(token);
    if (!auErr && au && au.user) authUser = au.user;
  }

  // REGISTER
  if (path === "register" && method === "POST") {
    if (isRateLimited("register:" + getClientIp(req), 5, 15 * 60 * 1000)) return rateLimited(req);
    let body: any; try { body = await req.json(); } catch { return error(req, "JSON invalido"); }
    const { name, email, phone, password } = body;
    if (!name || !email || !password) return error(req, "name, email y password son requeridos");
    if (String(password).length < 8) return error(req, "La contrasena debe tener al menos 8 caracteres");
    const { data: existing } = await supabase.from("profiles").select("id").eq("email", email).maybeSingle();
    if (existing) return error(req, "Ya existe una cuenta con este correo");
    // SEGURIDAD: el registro publico SIEMPRE crea un Cliente. El campo `role`
    // del body se ignora a proposito (antes cualquier persona podia enviar
    // role:"Administrador" y obtener una cuenta admin via ?ref=admin_XXX).
    // Los roles solo los asigna un administrador desde el panel (/users).
    const roleNorm = "Cliente";
    // Validar el referidor: si llega un id invalido o de alguien bloqueado se
    // ignora (asi el registro nunca falla por una referencia corrupta).
    let referrer_id = body.referrer_id ? String(body.referrer_id) : null;
    if (referrer_id) {
      const { data: refOk } = await supabase.from("profiles").select("id, status").eq("id", referrer_id).maybeSingle();
      if (!refOk || ["Bloqueado", "Inactivo", "Suspendido"].includes(refOk.status)) referrer_id = null;
    }
    // admin.createUser (con email_confirm) no envia email y no dispara el rate limit de SMTP
    const { data: created, error: createErr } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (createErr) return dbError(req, "create-user", createErr);
    const authId = created?.user?.id;
    if (!authId) return error(req, "No se pudo crear el usuario en Supabase Auth");
    // upsert para tolerar el trigger handle_new_user que ya inserta el perfil
    const { error: profileErr } = await supabase.from("profiles").upsert({
      id: authId,
      name,
      email,
      phone: phone || null,
      role: roleNorm,
      balance: 0,
      margin: 0,
      status: "Activo",
      referrer_id: referrer_id || null,
    }, { onConflict: "id" });
    if (profileErr) return dbError(req, "create-profile", profileErr);
    await audit(supabase, authId, "register", "profiles", authId, { email, role: roleNorm, referrer_id: referrer_id || null });
    return json(req, { ok: true, id: authId }, 201);
  }

  // CHECK-USER-STATUS (no lo usa el frontend; ya no revela si el correo existe)
  if (path === "check-user-status" && method === "POST") {
    if (isRateLimited("status:" + getClientIp(req), 30, 15 * 60 * 1000)) return rateLimited(req);
    let body: any; try { body = await req.json(); } catch { return error(req, "JSON invalido"); }
    const { email } = body;
    if (!email) return error(req, "email requerido");
    const { data: profile } = await supabase.from("profiles").select("status").eq("email", email).maybeSingle();
    if (!profile) return json(req, { blocked: false }, 200);
    return json(req, {
      blocked: ["Bloqueado", "Inactivo", "Suspendido"].includes(profile.status),
      status: profile.status,
    }, 200);
  }

  // FORGOT-PASSWORD — recuperación ASISTIDA por el administrador (sin correo SMTP)
  // El proyecto no tiene proveedor de email, así que aquí NO se envía ningún
  // enlace: se registra la solicitud (audit) para que un administrador genere la
  // clave nueva desde el panel (Usuarios -> Clave) y se la entregue al usuario
  // por WhatsApp/teléfono. Siempre responde ok (anti-enumeración).
  if (path === "forgot-password" && method === "POST") {
    if (isRateLimited("forgot:" + getClientIp(req), 5, 15 * 60 * 1000)) return rateLimited(req);
    let body: any; try { body = await req.json(); } catch { return error(req, "JSON invalido"); }
    const { email } = body;
    if (!email) return error(req, "email requerido");
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(String(email))) return error(req, "El formato del correo es invalido. Ejemplo: nombre@dominio.com");
    const { data: existing } = await supabase.from("profiles").select("id, email").eq("email", String(email).trim()).maybeSingle();
    if (existing) {
      await audit(supabase, existing.id, "password_reset_request", "profiles", existing.id, {
        email: existing.email,
        ip: getClientIp(req),
        via: "administrador-whatsapp",
      });
    }
    return json(req, { ok: true }, 200);
  }

  // RESET-PASSWORD
  if (path === "reset-password" && method === "POST") {
    let body: any; try { body = await req.json(); } catch { return error(req, "JSON invalido"); }
    const { token, password } = body;
    if (!token || !password) return error(req, "token y password son requeridos");
    if (String(password).length < 8) return error(req, "La contrasena debe tener al menos 8 caracteres");
    const { error: updErr } = await supabase.auth.updateUser(token, { password });
    if (updErr) return dbError(req, "reset-password", updErr);
    return json(req, { ok: true }, 200);
  }

  // CHANGE-PASSWORD (el propio usuario cambia su clave con la actual)
  if (path === "change-password" && method === "POST") {
    if (isRateLimited("change-pw:" + getClientIp(req), 10, 60 * 1000)) return rateLimited(req);
    if (!authUser) return error(req, "No autorizado", 401);
    let body: any; try { body = await req.json(); } catch { return error(req, "JSON invalido"); }
    const { currentPassword, newPassword } = body;
    if (!currentPassword || !newPassword) return error(req, "La contraseña actual y la nueva son requeridas");
    if (String(newPassword).length < 8) return error(req, "La nueva contrasena debe tener al menos 8 caracteres");
    const { data: me } = await supabase.from("profiles").select("email, status").eq("id", authUser.id).maybeSingle();
    if (!me) return error(req, "Sesion invalida");
    if (["Bloqueado", "Inactivo", "Suspendido"].includes(me.status)) return error(req, "Tu cuenta ha sido bloqueada", 403);
    // Verificar la contraseña actual antes de permitir el cambio (en authSupabase
    // para no contaminar la sesion del cliente de datos con el JWT del usuario)
    const { error: verErr } = await authSupabase.auth.signInWithPassword({ email: me.email, password: String(currentPassword) });
    if (verErr) return error(req, "La contraseña actual es incorrecta", 400);
    const { error: updErr } = await authSupabase.auth.admin.updateUserById(authUser.id, { password: String(newPassword) });
    if (updErr) return dbError(req, "change-password", updErr);
    await audit(supabase, authUser.id, "password_changed_self", "profiles", authUser.id, {});
    return json(req, { ok: true }, 200);
  }

  // LOGOUT (limpia la cookie httpOnly de sesion)
  if (path === "logout" && method === "POST") {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        ...corsHeadersFor(req),
        "Content-Type": "application/json",
        "Set-Cookie": "ds_token=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      },
    });
  }

  // LOGIN
  if (path === "login" && method === "POST") {
    if (isRateLimited("login:" + getClientIp(req), 15, 5 * 60 * 1000)) return rateLimited(req);
    let body: any; try { body = await req.json(); } catch { return error(req, "JSON invalido"); }
    const { email, password } = body;

    // Validacion de campos vacios
    if (!email && !password) return json(req, { error: "Ingresa tu correo y tu contrasena.", field: "all" }, 400);
    if (!email) return json(req, { error: "Ingresa tu correo electronico.", field: "email" }, 400);
    if (!password) return json(req, { error: "Ingresa tu contrasena.", field: "password" }, 400);

    // Validacion de formato de correo
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) return json(req, { error: "El formato del correo es invalido. Ejemplo: nombre@dominio.com", field: "email" }, 400);

    // Verificar si el correo existe en la base
    const { data: existingUser } = await supabase.from("profiles").select("id, email, status").eq("email", email).maybeSingle();
    if (!existingUser) {
      // No revelar si el correo existe (anti-enumeracion): mismo mensaje generico
      return json(req, { error: "Correo o contrasena incorrectos.", field: "all" }, 400);
    }

    // Verificar si la cuenta esta bloqueada/inactiva ANTES de validar la contrasena
    if (["Bloqueado", "Inactivo", "Suspendido"].includes(existingUser.status)) {
      return json(req, { error: "Tu cuenta ha sido bloqueada por un administrador.", blocked: true, status: existingUser.status }, 403);
    }

    // signIn en authSupabase (cliente aparte): asi el cliente `supabase` que
    // consulta profiles/orders/etc. conserva la service_role key y el login no
    // se rompe por RLS (las policies de profiles se endurecieron a 0 accesos).
    const { data: sessionData, error: loginErr } = await authSupabase.auth.signInWithPassword({ email, password });
    if (loginErr) {
      const msg = (loginErr.message || "").toLowerCase();
      if (msg.includes("blocked") || msg.includes("disabled") || msg.includes("banned")) {
        return json(req, { error: "Tu cuenta ha sido bloqueada por un administrador.", blocked: true }, 403);
      }
      if (msg.includes("invalid login credentials") || msg.includes("invalid_credentials") || msg.includes("password") || msg.includes("wrong")) {
        return json(req, { error: "Correo o contrasena incorrectos.", field: "all" }, 400);
      }
      return json(req, { error: "Correo o contrasena incorrectos.", field: "all" }, 400);
    }

    const authId = sessionData?.user?.id;
    const accessToken = sessionData?.session?.access_token;
    const { data: profile, error: profileErr } = await supabase.from("profiles").select("*").eq("id", authId).maybeSingle();
    if (profileErr || !profile) return error(req, "No se encontro el perfil del usuario");
    if (["Bloqueado", "Inactivo", "Suspendido"].includes(profile.status)) {
      return json(req, { error: "Tu cuenta ha sido bloqueada por un administrador.", blocked: true, status: profile.status }, 403);
    }
    // Sesion en cookie httpOnly (ademas de devolver el token para compatibilidad)
    return new Response(JSON.stringify({ token: accessToken, user: profile }), {
      status: 200,
      headers: {
        ...corsHeadersFor(req),
        "Content-Type": "application/json",
        // Cookie de sesion de PRIMERA PARTE: el navegador solo habla con /api/*
        // del propio dominio (proxy en Vercel), asi que SameSite=Lax es seguro
        // y ademas blinda contra CSRF desde otros sitios.
        "Set-Cookie": "ds_token=" + accessToken + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000",
      },
    });
  }

  // BOOTSTRAP
  if (path === "bootstrap" && (method === "GET" || method === "POST")) {
    if (!authUser) return error(req, "No autorizado", 401);
    const { data: profile } = await supabase.from("profiles").select("*").eq("id", authUser.id).maybeSingle();
    if (!profile) return error(req, "Sesion invalida");
    if (["Bloqueado", "Inactivo", "Suspendido"].includes(profile.status)) return json(req, { error: "Tu cuenta ha sido bloqueada por un administrador.", blocked: true, status: profile.status }, 403);
    const isAdmin = profile.role === "Administrador";
    // SEGURIDAD: los no-admins solo ven sus propios pedidos/reportes/recargas.
    // Antes /bootstrap devolvia TODAS las filas (incluidas las credenciales
    // delivered_data de otros clientes) a cualquier usuario logueado, porque
    // la service_role key salta las politicas RLS.
    const scopedOrders = isAdmin
      ? listAdminRows(supabase, "orders")
      : supabase.from("orders").select("*").eq("user_id", authUser.id).order("created_at", { ascending: false }).limit(1000);
    const scopedReports = isAdmin
      ? supabase.from("reports").select("*").order("created_at", { ascending: false }).limit(500)
      : supabase.from("reports").select("*").eq("user_id", authUser.id).order("created_at", { ascending: false }).limit(500);
    const scopedTopups = isAdmin
      ? listAdminRows(supabase, "topups")
      : supabase.from("topups").select("*").eq("user_id", authUser.id).order("created_at", { ascending: false }).limit(500);
    const scopedAdjustments = isAdmin
      ? supabase.from("balance_adjustments").select("*").order("created_at", { ascending: false }).limit(500)
      : supabase.from("balance_adjustments").select("*").eq("user_id", authUser.id).order("created_at", { ascending: false }).limit(500);
    const [pRes, oRes, rRes, tRes, aRes, sRes, uRes, iRes, adjRes, refStats] = await Promise.all([
      supabase.from("products").select("*").order("created_at", { ascending: true }).limit(1000),
      scopedOrders,
      scopedReports,
      scopedTopups,
      supabase.from("ads").select("*").order("created_at", { ascending: true }).limit(500),
      supabase.from("settings").select("*").limit(100),
      isAdmin ? listAdminRows(supabase, "profiles") : Promise.resolve({ data: [], error: null }),
      isAdmin ? supabase.from("inventory").select("*").limit(1000) : Promise.resolve({ data: [], error: null }),
      scopedAdjustments,
      referralStatsQuery(supabase, authUser.id),
    ]);
    if (oRes.error || tRes.error || uRes.error) {
      return dbError(req, "bootstrap-admin-data", oRes.error || tRes.error || uRes.error);
    }
    const settingsMap = {};
    for (const row of (sRes.data || [])) settingsMap[row.key] = row.value;

    // RED DE REFERIDOS: los no-admins (sobre todo el Revendedor) necesitan ver
    // a las personas que se registraron con su link y cuanto compran, para
    // gestionar su negocio. El admin ya recibe state.users completo.
    let network: any[] = [];
    if (!isAdmin) {
      const { data: refs } = await supabase
        .from("profiles")
        .select("id, name, email, created_at, status")
        .eq("referrer_id", authUser.id)
        .order("created_at", { ascending: false })
        .limit(300);
      const ids = (refs || []).map((r: any) => r.id);
      if (ids.length) {
        const cut = Date.now() - 30 * 86400000;
        const byUser: any = {};
        const { data: ords } = await supabase
          .from("orders")
          .select("user_id, amount, status, created_at")
          .in("user_id", ids)
          .limit(5000);
        for (const o of (ords || [])) {
          if (o.status === "Cancelado" || o.status === "Reembolsado") continue;
          const b = (byUser[o.user_id] = byUser[o.user_id] || { purchases: 0, spent: 0, purchases30: 0, spent30: 0 });
          b.purchases += 1;
          b.spent += Number(o.amount || 0);
          if (new Date(o.created_at).getTime() >= cut) {
            b.purchases30 += 1;
            b.spent30 += Number(o.amount || 0);
          }
        }
        network = (refs || []).map((r: any) => ({
          id: r.id,
          name: r.name,
          email: r.email,
          created_at: r.created_at,
          status: r.status,
          ...(byUser[r.id] || { purchases: 0, spent: 0, purchases30: 0, spent30: 0 }),
        }));
      }
    }
    return json(req, {
      user: profile,
      products: pRes.data || [],
      orders: oRes.data || [],
      reports: rRes.data || [],
      topups: tRes.data || [],
      ads: aRes.data || [],
      users: uRes.data || [],
      inventory: iRes.data || [],
      adjustments: adjRes.data || [],
      referralStats: refStats || { count: 0, sales: 0, earned: 0 },
      network,
      settings: settingsMap,
      notifications: [],
    }, 200);
  }

  // AUDIT-LOG (solo admin: ver trazabilidad de acciones)
  if (path === "audit-log" && method === "GET") {
    if (!authUser) return error(req, "No autorizado", 401);
    const { data: prof } = await supabase.from("profiles").select("role").eq("id", authUser.id).maybeSingle();
    if (!prof || prof.role !== "Administrador") return error(req, "Solo administradores", 403);
    const { data: rows } = await supabase.from("audit_log").select("*").order("created_at", { ascending: false }).limit(500);
    return json(req, rows || [], 200);
  }

  // PUSH: clave publica VAPID (para que el frontend pueda suscribirse)
  if (path === "push/vapid-key" && method === "GET") {
    const app = await pushInit();
    if (!app || !_pushAppKey) return json(req, { ok: false, error: "push no configurado" }, 503);
    return json(req, { publicKey: _pushAppKey }, 200);
  }
  // PUSH: registrar suscripcion del usuario logueado
  if (path === "push/subscribe" && method === "POST") {
    if (!authUser) return error(req, "No autorizado", 401);
    let body: any; try { body = await req.json(); } catch { return error(req, "JSON invalido"); }
    const endpoint = String(body.endpoint || "");
    const p256dh = String(body.p256dh || (body.keys && body.keys.p256dh) || "");
    const auth = String(body.auth || (body.keys && body.keys.auth) || "");
    if (!endpoint || !p256dh || !auth) return error(req, "Suscripcion incompleta");
    // Un solo endpoint por usuario: si ya existe otra fila con este endpoint
    // (por ejemplo de un usuario previo en el mismo navegador), se reasigna.
    const { error: delErr } = await supabase.from("push_subscriptions").delete().eq("endpoint", endpoint);
    if (delErr) return dbError(req, "push-del", delErr);
    const { error: insErr } = await supabase.from("push_subscriptions").insert({
      user_id: authUser.id,
      endpoint,
      p256dh,
      auth,
      user_agent: (req.headers.get("user-agent") || "").slice(0, 300),
    });
    if (insErr) return dbError(req, "push-sub", insErr);
    return json(req, { ok: true }, 201);
  }
  // PUSH: eliminar suscripcion
  if (path === "push/unsubscribe" && method === "POST") {
    if (!authUser) return error(req, "No autorizado", 401);
    let body: any; try { body = await req.json(); } catch { return error(req, "JSON invalido"); }
    const endpoint = String(body.endpoint || "");
    if (!endpoint) return error(req, "endpoint requerido");
    const { error: delErr } = await supabase.from("push_subscriptions").delete().eq("endpoint", endpoint).eq("user_id", authUser.id);
    if (delErr) return dbError(req, "push-unsub", delErr);
    return json(req, { ok: true }, 200);
  }
  // PUSH: notificacion de prueba al propio usuario
  if (path === "push/test" && method === "POST") {
    if (!authUser) return error(req, "No autorizado", 401);
    firePush(pushToUsers(supabase, [authUser.id], {
      title: "🔔 Distrito Streaming",
      body: "¡Notificaciones activadas! Recibirás avisos de recargas, reportes y ventas aquí.",
      tag: "push-test",
    }));
    return json(req, { ok: true }, 200);
  }

  // BUY (atomico: un solo UPDATE reclama el inventario con guarda de estado)
  if (path === "buy" && method === "POST") {
    if (!authUser) return error(req, "No autorizado", 401);
    // Rate-limit por usuario (no por IP): un comprador legítimo no hace más de
    // 15 transacciones por minuto; frena martilleo del endpoint y scraping de
    // stock sin depender de la IP (que viaja en headers y se puede rotar).
    if (isRateLimited("buy:" + authUser.id, 15, 60 * 1000)) return rateLimited(req);
    let body: any; try { body = await req.json(); } catch { return error(req, "JSON invalido"); }
    const { data: profile, error: profileErr } = await supabase.from("profiles").select("*").eq("id", authUser.id).maybeSingle();
    if (profileErr || !profile) return error(req, "Sesion invalida");
    if (["Bloqueado", "Inactivo", "Suspendido"].includes(profile.status)) return error(req, "Tu cuenta ha sido bloqueada por un administrador.", 403);
    const productId = body.product_id;
    if (body.checkout_key) {
      if (Number(body.quantity ?? 1) !== 1) return error(req, "Solicita un plan por pedido");
      const { data, error: orderError } = await supabase.rpc("distrito_request_supplier_order", {
        p_buyer: authUser.id, p_product: productId, p_key: body.checkout_key,
      });
      if (orderError) return adminOperationError(req, orderError);
      if (data.created) firePush(pushToAdmins(supabase, {
        title: "Nuevo pedido por entregar", body: data.orders[0].product_name, tag: "supplier-order", view: "sales",
      }));
      return json(req, { orders: data.orders, balance: data.balance }, 200);
    }
    const quantity = Math.max(1, Math.min(10, Number(body.quantity || 1)));
    const { data: product } = await supabase.from("products").select("*").eq("id", productId).maybeSingle();
    if (!product) return error(req, "Producto no encontrado");
    if (product.status !== "Activo") return error(req, "Producto no disponible");
    if (product.delivery_mode === "supplier") return error(req, "Actualiza la tienda para pedir este plan");
    if (Number(product.stock || 0) < quantity) return error(req, "Stock insuficiente");
    // TOPE DE CUENTAS ACTIVAS POR PRODUCTO (regla de negocio, ahora también en
    // servidor). Antes vivía solo en el frontend (canBuyProduct) y un Cliente
    // podía acaparar comprando de más por API directa. Mismo criterio que la UI:
    //  - Compartida: máximo 2 cuentas activas simultáneas por producto
    //  - Personal: máximo 1
    //  - Revendedor: compra al mayor sin tope (kit mayorista)
    //  - Administrador: operador de confianza (compras internas al costo)
    // Cuenta como activa toda orden del producto que no esté vencida ni
    // cancelada/reembolsada (misma lógica de operatorCount() en el frontend).
    if (profile.role === "Cliente") {
      const isPersonal = product.shared === false || String(product.share_type || "").toLowerCase() === "personal";
      const maxActive = isPersonal ? 1 : 2;
      const { data: prevOrders } = await supabase
        .from("orders")
        .select("expires_at, status")
        .eq("user_id", authUser.id)
        .eq("product_id", productId)
        .limit(1000);
      const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
      const activeCount = (prevOrders || []).filter((o: any) => {
        const st = String(o.status || "").toLowerCase();
        if (st.includes("cancel") || st.includes("reembol") || st.includes("reembolso")) return false;
        if (!o.expires_at) return true;
        let end = /^\d{4}-\d{2}-\d{2}$/.test(String(o.expires_at))
          ? new Date(String(o.expires_at) + "T00:00:00")
          : new Date(o.expires_at);
        if (isNaN(end.getTime())) return true;
        end.setHours(0, 0, 0, 0);
        const left = Math.ceil((end.getTime() - todayStart.getTime()) / 86400000);
        return left >= 0 || st.includes("pend") || st.includes("proces");
      }).length;
      if (activeCount + quantity > maxActive) {
        return error(req, isPersonal
          ? "Límite alcanzado: solo puedes tener 1 cuenta personal activa de este producto. Espera a que venza para renovar."
          : `Límite alcanzado: máximo ${maxActive} cuentas activas por producto. Espera a que venzan para renovar.`);
      }
    }
    // Reglas reales de precio (espejo exacto del frontend salePrice()):
    //  - Cliente final: paga el PRECIO DE VENTA publicado del producto
    //  - Revendedor: paga costo × (1 + margen%/100) al comprar inventario
    //  - Administrador: paga el costo proveedor (compras internas/prueba)
    const cost = Number(product.provider_price ?? product.base_price ?? 0);
    const retail = Number(product.price ?? 0);
    const marginPct = Math.min(100, Math.max(0, Number(profile.margin ?? 0)));
    const isAdmin = profile.role === "Administrador";
    const price = isAdmin
      ? cost
      : profile.role === "Revendedor"
      ? Math.round(cost * (1 + marginPct / 100))
      : retail > 0 ? retail : cost;
    const total = price * quantity;
    const balanceBefore = Number(profile.balance || 0);
    if (!isAdmin && balanceBefore < total) return error(req, "Saldo insuficiente");

    // 1) CLAIM ATOMICO cuenta por cuenta (CAS): se selecciona 1 fila Disponible
    //    y se actualiza solo si SIGUE Disponible (.eq status). Si dos compradores
    //    eligen la misma cuenta, solo uno gana el UPDATE; el otro reintenta con
    //    la siguiente. Asi nunca se entrega dos veces la misma cuenta (PostgREST
    //    no respeta LIMIT en UPDATE, por eso el claim es por fila).
    const taken: any[] = [];
    const seen = new Set<string>();
    const maxAttempts = quantity + 3;
    for (let attempt = 0; attempt < maxAttempts && taken.length < quantity; attempt++) {
      const { data: cand } = await supabase
        .from("inventory")
        .select("id")
        .eq("product_id", productId)
        .eq("status", "Disponible")
        .order("created_at", { ascending: true })
        .limit(1);
      const row = cand && cand[0];
      if (!row || seen.has(row.id)) break;
      seen.add(row.id);
      const { data: upd, error: updErr } = await supabase
        .from("inventory")
        .update({
          status: "Entregada",
          delivery_date: new Date().toISOString(),
          assigned_user_id: authUser.id,
        })
        .eq("id", row.id)
        .eq("status", "Disponible")
        .select("id, email, password, profile, pin, expiry_date")
        .maybeSingle();
      if (updErr) return dbError(req, "claim-inventory", updErr);
      if (upd) taken.push(upd);
    }
    if (taken.length < quantity) {
      // No alcanzaron las cuentas: devolver las tomadas a Disponible
      if (taken.length > 0) {
        await supabase.from("inventory").update({ status: "Disponible", delivery_date: null, assigned_user_id: null })
          .in("id", taken.map((a: any) => a.id));
      }
      return error(req, "No hay cuentas disponibles para este producto");
    }

    const release = () => supabase.from("inventory").update({ status: "Disponible", delivery_date: null, assigned_user_id: null })
      .in("id", taken.map((a: any) => a.id));

    try {
      // 2) Crear pedidos (1 fila por cuenta entregada). Cada fila representa UNA
      //    cuenta al PRECIO UNITARIO (price) que paga este comprador: así la suma
      //    de filas == total de la transacción y los totales de la app (historial,
      //    CSV, ingresos del admin, red de referidos) no se multiplican por
      //    quantity. Antes se grababa `total` (precio x cantidad) en CADA fila:
      //    comprar 3 cuentas generaba 3 filas de $39.000 = $117.000 en vez de $39.000.
      const { data: orderInserts, error: orderErr } = await supabase.from("orders").insert(
        taken.map((acc: any) => ({
          user_id: authUser.id,
          product_id: productId,
          product_name: product.name,
          client_name: profile.name || profile.email,
          quantity: 1,
          amount: price,
          total: price,
          provider_price: cost,
          delivered_data: [acc.email, acc.password, acc.profile, acc.pin].filter(Boolean).join(" | "),
          credentials: [acc.email, acc.password].filter(Boolean).join(" | "),
          status: "Entregado",
          code: randomCode("ORD"),
          expires_at: acc.expiry_date ? new Date(acc.expiry_date + "T00:00:00").toISOString() : null,
        }))
      ).select("id");
      if (orderErr) throw orderErr;

      // 3) Stock con guarda optimista (evita perdidas de actualizacion)
      const { data: stockRow } = await supabase.from("products").select("stock").eq("id", productId).maybeSingle();
      const stockFresh = Number(stockRow?.stock || 0);
      const { data: stockUpd, error: stockErr } = await supabase.from("products")
        .update({ stock: Math.max(0, stockFresh - taken.length) })
        .eq("id", productId)
        .eq("stock", stockFresh)
        .select("stock");
      if (stockErr) throw stockErr;
      if (!stockUpd || stockUpd.length === 0) throw new Error("stock-conflict");

      // 4) Saldo con guarda optimista (solo clientes/revendedores)
      if (!isAdmin) {
        const { data: balUpd, error: balErr } = await supabase.from("profiles")
          .update({ balance: balanceBefore - total })
          .eq("id", authUser.id)
          .eq("balance", balanceBefore)
          .select("balance");
        if (balErr) throw balErr;
        if (!balUpd || balUpd.length === 0) throw new Error("balance-conflict");
      }

      // 5) Comision por referido: si el comprador se registro con el link de
      //    alguien, ese referidor gana un % de la venta (tier Bronce..Diamante).
      if (!isAdmin && profile.referrer_id && profile.referrer_id !== authUser.id) {
        const firstOrder = (orderInserts || [])[0] || null;
        await creditReferralCommission(
          supabase,
          profile.referrer_id,
          total,
          firstOrder?.id || null,
          profile.name || profile.email || ""
        );
      }

      const finalOrders = (orderInserts || []).map((row, i) => {
        const acc = taken[i] || {};
        return { ...row, delivered_data: [acc.email, acc.password, acc.profile, acc.pin].filter(Boolean).join(" | ") };
      });
      const newBalance = isAdmin ? profile.balance : balanceBefore - total;
      return json(req, { orders: finalOrders, balance: newBalance }, 200);
    } catch (err) {
      // Cualquier fallo posterior al claim: liberar el inventario tomado
      await release();
      const msg = err && (err as any).message;
      if (msg === "balance-conflict") return error(req, "Tu saldo cambió. Intenta de nuevo.", 400);
      if (msg === "stock-conflict") return error(req, "El stock cambió. Intenta de nuevo.", 400);
      return error(req, "No se pudo completar la compra. Intenta de nuevo.", 400);
    }
  }

  // CRUD GENERICO
  if (ALLOWED_TABLES.has(path.split("/")[0]) && ["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method)) {
    if (!authUser) return error(req, "No autorizado", 401);
    const { data: profile, error: profErr } = await supabase.from("profiles").select("role, status, id, name, email").eq("id", authUser.id).maybeSingle();
    if (profErr || !profile) return error(req, "Sesion invalida");
    if (["Bloqueado", "Inactivo", "Suspendido"].includes(profile.status)) return error(req, "Tu cuenta ha sido bloqueada por un administrador.", 403);
    const table = path.split("/")[0];
    const resourceId = path.split("/")[1] || null;
    const isAdmin = profile.role === "Administrador";
    if (method === "GET") {
      if (!isAdmin) {
        if (["orders", "reports", "topups"].includes(table)) {
          const { data: rows } = await supabase.from(table).select("*").eq("user_id", authUser.id).limit(1000);
          return json(req, rows || [], 200);
        }
        return json(req, [], 200);
      }
      const { data: rows, error: listError } = table === "topups"
        ? await listAdminRows(supabase, "topups")
        : await supabase.from(table === "users" ? "profiles" : table).select("*").limit(1000);
      if (listError) return dbError(req, "list-" + table, listError);
      return json(req, rows || [], 200);
    }
    let body: any = {};
    try { body = await req.json() || {}; } catch {}
    // users POST
    if (table === "users" && method === "POST") {
      if (!isAdmin) return error(req, "Solo administradores pueden crear usuarios", 403);
      const { name, email, password, role, balance, margin } = body;
      if (!name || !email || !password) return error(req, "name, email y password son requeridos");
      const { data: existing } = await supabase.from("profiles").select("id").eq("email", email).maybeSingle();
      if (existing) return error(req, "Ya existe una cuenta con este correo");
      const { data: created, error: createErr } = await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
      });
      if (createErr) return dbError(req, "create-user", createErr);
      const authId = created?.user?.id;
      if (!authId) return error(req, "No se pudo crear el usuario");
      const roleNorm = role === "Administrador" ? "Administrador" : role === "Revendedor" ? "Revendedor" : "Cliente";
      // upsert para tolerar el trigger handle_new_user que ya inserta el perfil
      const { error: profileErr } = await supabase.from("profiles").upsert({
        id: authId,
        name,
        email,
        role: roleNorm,
        balance: Number(balance || 0),
        margin: Math.min(100, Math.max(0, Number(margin || 0))),
        status: "Activo",
      }, { onConflict: "id" });
      if (profileErr) return dbError(req, "create-profile", profileErr);
      await audit(supabase, authUser.id, "user_create", "profiles", authId, { email, role: roleNorm, balance: Number(balance || 0) });
      return json(req, { ok: true, id: authId }, 201);
    }
    // users PATCH
    if (table === "users" && method === "PATCH") {
      if (!isAdmin) return error(req, "Solo administradores pueden editar usuarios", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      // Un admin no puede cambiar su propio rol ni bloquearse a si mismo
      if (id === authUser.id && (body.role || body.status)) {
        return error(req, "No puedes cambiar tu propio rol o estado", 403);
      }
      const patch = { ...body };
      delete patch.id;
      delete patch.increment_copies;
      // Motivo del ajuste de saldo (si lo hay): se registra aparte, no es columna de profiles
      const balanceReason = String(body.balance_reason || "").trim();
      delete patch.balance_reason;
      const delta = patch.balance_delta;
      delete patch.balance_delta;
      if (delta !== undefined) {
        if (Object.keys(patch).some(key => !["name", "role", "margin"].includes(key))
            || !Number.isSafeInteger(delta) || delta === 0 || !balanceReason) {
          return error(req, "Indica un monto válido y el motivo del ajuste", 400);
        }
        const { data: account, error: adjustmentError } = await supabase.rpc("distrito_adjust_user_balance", {
          p_id: id, p_delta: delta, p_reason: balanceReason, p_actor: authUser.id,
          p_name: patch.name ?? null, p_role: patch.role ?? null, p_margin: patch.margin ?? null,
        });
        if (adjustmentError) return adminOperationError(req, adjustmentError);
        return json(req, [account], 200);
      }
      const hasPassword = patch.password !== undefined && patch.password !== null && patch.password !== "";
      const newPassword = patch.password;
      delete patch.password;
      if (hasPassword) {
        if (String(newPassword).length < 8) return error(req, "La contrasena debe tener al menos 8 caracteres");
        const { error: pwdErr } = await supabase.auth.admin.updateUserById(id, { password: newPassword });
        if (pwdErr) return dbError(req, "update-password", pwdErr);
        await audit(supabase, authUser.id, "user_password_reset", "profiles", id, {});
        if (!Object.keys(patch).length) return json(req, { ok: true }, 200);
      }
      // Ajuste de saldo: registrar movimiento + avisar al usuario (solo si realmente cambió)
      if (patch.balance !== undefined && patch.balance !== null) {
        const { data: cur } = await supabase.from("profiles").select("balance, name, email").eq("id", id).maybeSingle();
        const oldBal = Number(cur?.balance ?? 0);
        const newBal = Number(patch.balance);
        const delta = newBal - oldBal;
        if (delta !== 0) {
          if (!balanceReason) return error(req, "Debes escribir un motivo para el ajuste de saldo", 400);
          await supabase.from("balance_adjustments").insert({
            user_id: id,
            amount: delta,
            reason: balanceReason,
            created_by: authUser.id,
          });
          await audit(supabase, authUser.id, "balance_adjust", "profiles", id, {
            user_id: id,
            delta,
            old_balance: oldBal,
            new_balance: newBal,
            reason: balanceReason,
          });
          // Avisar al usuario del ajuste (abono o descuento)
          const deltaLabel = delta > 0 ? "agregó" : "descontó";
          const abs = Math.abs(delta).toLocaleString("es-CO");
          firePush(pushToUsers(supabase, [id], {
            title: delta > 0 ? "💰 Saldo agregado" : "💸 Saldo descontado",
            body: `El administrador te ${deltaLabel} $${abs} de saldo. Motivo: ${balanceReason}.`,
            tag: "balance-adjust",
            view: "history",
          }));
        }
      }
      const { data, error: updErr } = await supabase.from("profiles").update(patch).eq("id", id).select("*");
      if (updErr) return dbError(req, "update", updErr);
      await audit(supabase, authUser.id, "user_update", "profiles", id, patch);
      return json(req, data || [], 200);
    }
    // users DELETE
    if (table === "users" && method === "DELETE") {
      if (!isAdmin) return error(req, "Solo administradores pueden eliminar usuarios", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      if (id === authUser.id) return error(req, "No puedes eliminar tu propia cuenta", 403);
      const { error: delErr } = await supabase.rpc("distrito_delete_unused_account", {
        p_id: id, p_actor: authUser.id,
      });
      if (delErr) return adminOperationError(req, delErr);
      return json(req, { ok: true }, 200);
    }
    // ads increment_copies
    if (table === "ads" && method === "PATCH" && body.increment_copies) {
      const { data: row } = await supabase.from("ads").select("copies").eq("id", body.id).maybeSingle();
      const copies = Number(row?.copies || 0) + 1;
      const { error: updErr } = await supabase.from("ads").update({ copies }).eq("id", body.id);
      if (updErr) return dbError(req, "update", updErr);
      return json(req, { ok: true }, 200);
    }
    // settings PUT
    if (table === "settings" && method === "PUT") {
      if (!isAdmin) return error(req, "Solo administradores pueden editar configuracion", 403);
      const { key, value } = body;
      if (!key) return error(req, "key requerido");
      const { data, error: upsertErr } = await supabase.from("settings").upsert({ key, value, updated_at: new Date().toISOString() }).select("*");
      if (upsertErr) return dbError(req, "settings", upsertErr);
      return json(req, data || [], 200);
    }
    // reports POST
    if (table === "reports" && method === "POST") {
      const { order_id, product_name, account_data, reason, description } = body;
      const { data: order } = await supabase.from("orders").select("*").eq("id", order_id || "").maybeSingle();
      if (order && !isAdmin && order.user_id !== authUser.id) return error(req, "No autorizado", 403);
      const { data, error: insErr } = await supabase.from("reports").insert({
        user_id: authUser.id,
        order_id: order_id || null,
        product_name: product_name || order?.product_name || null,
        client_name: profile.name || profile.email || null,
        account_data: account_data || null,
        reason: reason || null,
        description: description || null,
        status: "Abierto",
      }).select("*");
      if (insErr) return dbError(req, "insert", insErr);
      // Avisar a los administradores: hay un nuevo reporte por atender
      firePush(pushToAdmins(supabase, {
        title: "🚨 Nuevo reporte",
        body: `${profile.name || "Un usuario"} abrió un reporte${product_name ? " sobre " + product_name : ""}${reason ? " (" + reason + ")" : ""}.`,
        tag: "report-open",
        view: "reports",
      }));
      return json(req, data || [], 201);
    }
    // topups POST
    if (table === "topups" && method === "POST") {
      const { amount, method: payMethod, reference } = body;
      const { data, error: insErr } = await supabase.from("topups").insert({
        user_id: authUser.id,
        amount: Number(amount || 0),
        method: payMethod || "WhatsApp",
        reference: reference || null,
        status: "Pendiente",
      }).select("*");
      if (insErr) return dbError(req, "insert", insErr);
      // Avisar a los administradores: hay una recarga pendiente por aprobar
      firePush(pushToAdmins(supabase, {
        title: "💰 Recarga pendiente",
        body: `${profile.name || "Un usuario"} solicitó recargar $${Number(amount || 0).toLocaleString("es-CO")}. Revisa el panel de recargas.`,
        tag: "topup-pending",
        view: "payments",
      }));
      return json(req, data || [], 201);
    }
    // inventory POST
    if (table === "inventory" && method === "POST") {
      if (!isAdmin) return error(req, "Solo administradores pueden gestionar inventario", 403);
      const { data, error: insErr } = await supabase.from("inventory").insert({ ...body, status: body.status || "Disponible" }).select("*");
      if (insErr) return dbError(req, "insert", insErr);
      // Nueva cuenta disponible -> el producto gana +1 en la tienda
      await syncProductStock(supabase, (data && data[0] && data[0].product_id) || body.product_id);
      return json(req, data || [], 201);
    }
    // inventory PATCH
    if (table === "inventory" && method === "PATCH") {
      if (!isAdmin) return error(req, "Solo administradores pueden editar inventario", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      const patch = { ...body };
      delete patch.id;
      const { data: prev } = await supabase.from("inventory").select("product_id, status").eq("id", id).maybeSingle();
      const { data, error: updErr } = await supabase.from("inventory").update(patch).eq("id", id);
      if (updErr) return dbError(req, "update", updErr);
      // Si cambió el producto o el estado (Disponible <-> Entregada), refrescar stock
      await syncProductStock(supabase, prev && prev.product_id);
      if (patch.product_id && (!prev || patch.product_id !== prev.product_id)) {
        await syncProductStock(supabase, patch.product_id);
      }
      return json(req, data || [], 200);
    }
    // inventory DELETE
    if (table === "inventory" && method === "DELETE") {
      if (!isAdmin) return error(req, "Solo administradores pueden eliminar cuentas", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      const { data: victim } = await supabase.from("inventory").select("product_id").eq("id", id).maybeSingle();
      const { error: delErr } = await supabase.from("inventory").delete().eq("id", id);
      if (delErr) return dbError(req, "delete", delErr);
      // Cuenta eliminada -> el producto pierde +1 en la tienda
      await syncProductStock(supabase, victim && victim.product_id);
      return json(req, { ok: true }, 200);
    }
    // products POST
    if (table === "products" && method === "POST") {
      if (!isAdmin) return error(req, "Solo administradores pueden gestionar productos", 403);
      const { data, error: insErr } = await supabase.from("products").insert({ ...body, status: body.status || "Activo" }).select("*");
      if (insErr) return dbError(req, "insert", insErr);
      return json(req, data || [], 201);
    }
    // products PATCH
    if (table === "products" && method === "PATCH") {
      if (!isAdmin) return error(req, "Solo administradores pueden editar productos", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      const patch = { ...body };
      delete patch.id;
      const { data, error: updErr } = await supabase.from("products").update(patch).eq("id", id);
      if (updErr) return dbError(req, "update", updErr);
      return json(req, data || [], 200);
    }
    // products DELETE
    if (table === "products" && method === "DELETE") {
      if (!isAdmin) return error(req, "Solo administradores pueden eliminar productos", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      const { error: delErr } = await supabase.from("products").delete().eq("id", id);
      if (delErr) return dbError(req, "delete", delErr);
      return json(req, { ok: true }, 200);
    }
    // reports PATCH
    if (table === "reports" && method === "PATCH") {
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      const { data: repoTarget } = await supabase.from("reports").select("id, user_id, status").eq("id", id).maybeSingle();
      if (!repoTarget) return error(req, "Reporte no encontrado");
      // El DUEÑO del reporte puede agregar información (client_reply) mientras esté abierto
      const ownerReplying = !isAdmin && repoTarget.user_id === authUser.id;
      if (ownerReplying) {
        const keys = Object.keys(body).filter(k => k !== "id");
        if (keys.length !== 1 || keys[0] !== "client_reply") {
          return error(req, "Solo puedes agregar información a tu reporte", 403);
        }
        const texto = String(body.client_reply || "").trim();
        if (texto.length < 3) return error(req, "Escribe tu información antes de enviar");
        if (repoTarget.status === "Resuelto" || repoTarget.status === "Rechazado") {
          return error(req, "Este reporte ya está cerrado y no acepta más información", 403);
        }
        const { data: prevRep } = await supabase.from("reports").select("client_reply").eq("id", id).maybeSingle();
        const merged = prevRep && prevRep.client_reply ? String(prevRep.client_reply) + "\n\n💬 " + texto : texto;
        const { data: updRep, error: updRepErr } = await supabase.from("reports")
          .update({ client_reply: merged, client_replied_at: new Date().toISOString(), updated_at: new Date().toISOString() })
          .eq("id", id);
        if (updRepErr) return dbError(req, "update", updRepErr);
        // Avisar a los administradores que hay info nueva del cliente
        firePush(pushToAdmins(supabase, {
          title: "💬 El cliente respondió",
          body: `${profile.name || "Un cliente"} agregó información a un reporte. Revisa el detalle.`,
          tag: "report-client-reply",
          view: "reports",
        }));
        return json(req, updRep || [], 200);
      }
      if (!isAdmin) return error(req, "Solo administradores pueden actualizar reportes", 403);
      const patch = { ...body };
      delete patch.id;
      await audit(supabase, authUser.id, "report_update", "reports", id, patch);
      const { data: report } = await supabase.from("reports").select("*").eq("id", id).maybeSingle();
      const statusChanged = report && patch.status && patch.status !== report.status;
      const { data, error: updErr } = await supabase.from("reports").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
      if (updErr) return dbError(req, "update", updErr);
      // Si un reporte fue resuelto/rechazado, avisar al usuario que lo creó
      if (report && report.user_id && statusChanged && (patch.status === "Resuelto" || patch.status === "Rechazado")) {
        firePush(pushToUsers(supabase, [report.user_id], {
          title: patch.status === "Resuelto" ? "✅ Reporte resuelto" : "ℹ️ Reporte cerrado",
          body: `Tu reporte${report.product_name ? " de " + report.product_name : ""} fue ${patch.status === "Resuelto" ? "resuelto" : "cerrado"}${patch.solution ? ". " + String(patch.solution).slice(0, 140) : ""}.`,
          tag: "report-" + patch.status.toLowerCase(),
          view: "",
        }));
      }
      return json(req, data || [], 200);
    }
    // reports DELETE
    if (table === "reports" && method === "DELETE") {
      if (!isAdmin) return error(req, "Solo administradores pueden eliminar reportes", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      const { error: delErr } = await supabase.from("reports").delete().eq("id", id);
      if (delErr) return dbError(req, "delete", delErr);
      return json(req, { ok: true }, 200);
    }
    // topups PATCH
    if (table === "topups" && method === "PATCH") {
      if (!isAdmin) return error(req, "Solo administradores pueden aprobar recargas", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      const { data, error: reviewError } = await supabase.rpc("distrito_review_topup", {
        p_id: id, p_status: body.status ?? null, p_notes: body.notes ?? null, p_actor: authUser.id,
      });
      if (reviewError) return adminOperationError(req, reviewError);
      const topup = data.topup;
      if (data.changed) {
        const approved = topup.status === "Aprobada";
        firePush(pushToUsers(supabase, [topup.user_id], {
          title: approved ? "Recarga aprobada" : "Recarga rechazada",
          body: approved
            ? `Tu recarga de $${Number(topup.amount).toLocaleString("es-CO")} fue acreditada.`
            : "Si crees que es un error, contacta al administrador.",
          tag: approved ? "topup-approved" : "topup-rejected",
          view: "payments",
        }));
      }
      return json(req, [topup], 200);
    }
    // topups DELETE
    if (table === "topups" && method === "DELETE") {
      if (!isAdmin) return error(req, "Solo administradores pueden eliminar recargas", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      const { error: delErr } = await supabase.from("topups").delete().eq("id", id);
      if (delErr) return dbError(req, "delete", delErr);
      return json(req, { ok: true }, 200);
    }
    // orders PATCH (solo admin: reentregar, cambiar estado, cancelar/reembolsar)
    if (table === "orders" && method === "PATCH") {
      if (!isAdmin) return error(req, "Solo administradores pueden gestionar ventas", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      const { data: row } = await supabase.from("orders").select("*").eq("id", id).maybeSingle();
      if (!row) return error(req, "Venta no encontrada", 404);
      const patch: any = { ...body };
      delete patch.id;
      if (["Cancelado", "Reembolsado"].includes(patch.status)) {
        if (Object.keys(patch).length !== 1) return error(req, "Envía el reembolso como una operación independiente", 400);
        const { data, error: refundError } = await supabase.rpc("distrito_refund_sale", {
          p_id: id, p_status: patch.status, p_actor: authUser.id,
        });
        if (refundError) return adminOperationError(req, refundError);
        if (data.refund > 0) firePush(pushToUsers(supabase, [data.order.user_id], {
          title: "Saldo devuelto",
          body: `Te devolvimos $${Number(data.refund).toLocaleString("es-CO")} por la venta ${data.order.code || ""}.`,
          tag: "order-refund", view: "history",
        }));
        return json(req, [data.order], 200);
      }
      if (row.checkout_key && row.status === "Pendiente") {
        const reference = typeof patch.supplier_reference === "string" ? patch.supplier_reference.trim() : "";
        const access = typeof patch.delivered_data === "string" ? patch.delivered_data.trim() : "";
        const expiry = typeof patch.expires_at === "string" && /^\d{4}-\d{2}-\d{2}$/.test(patch.expires_at)
          ? new Date(patch.expires_at + "T23:59:59-05:00") : null;
        if (patch.status !== "Entregado" || !reference || reference.length > 100 ||
            !access || access.length > 2000 || !expiry || !(expiry.getTime() > Date.now())) {
          return error(req, "Ingresa una referencia, los datos de entrega y un vencimiento válido");
        }
        const { data: delivered, error: deliveryError } = await supabase.from("orders")
          .update({ status: "Entregado", supplier_reference: reference, delivered_data: access,
            expires_at: expiry.toISOString(), updated_at: new Date().toISOString() })
          .eq("id", id).eq("status", "Pendiente").select("*").maybeSingle();
        if (deliveryError) return dbError(req, "supplier-delivery", deliveryError);
        if (!delivered) return error(req, "El pedido ya fue actualizado", 409);
        await audit(supabase, authUser.id, "order_update", "orders", id, { status: "Entregado", supplier_reference: reference });
        firePush(pushToUsers(supabase, [delivered.user_id], {
          title: "Tu pedido está listo", body: "Consulta los datos en Mis pedidos.", tag: "supplier-delivered", view: "orders",
        }));
        return json(req, [delivered], 200);
      }
      // Reentrega: si el admin cambia los datos entregados, la venta vuelve a Entregado
      if (patch.delivered_data !== undefined && patch.status === undefined) patch.status = "Entregado";
      const { data, error: updErr } = await supabase.from("orders").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id).not("status", "in", "(Cancelado,Reembolsado)").select("*");
      if (updErr) return dbError(req, "update", updErr);
      if (!data?.length) return error(req, "La venta ya fue cerrada", 409);
      await audit(supabase, authUser.id, "order_update", "orders", id, {
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.delivered_data !== undefined ? { redelivered: true } : {}),
        user_id: row.user_id,
        amount: Number(row.amount ?? row.total ?? 0),
      });
      return json(req, data || [], 200);
    }
    // orders DELETE (solo admin)
    if (table === "orders" && method === "DELETE") {
      if (!isAdmin) return error(req, "Solo administradores pueden eliminar ventas", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      const { data: row } = await supabase.from("orders").select("*").eq("id", id).maybeSingle();
      if (!row) return error(req, "Venta no encontrada", 404);
      if (row.checkout_key) return error(req, "Los pedidos por encargo se conservan en el historial. Usa el reembolso si corresponde.", 409);
      const { error: delErr } = await supabase.from("orders").delete().eq("id", id);
      if (delErr) return dbError(req, "delete", delErr);
      await audit(supabase, authUser.id, "order_delete", "orders", id, {
        code: row.code || null,
        product_name: row.product_name || null,
        amount: Number(row.amount ?? row.total ?? 0),
        user_id: row.user_id,
      });
      return json(req, { ok: true }, 200);
    }
    // ads POST
    if (table === "ads" && method === "POST") {
      if (!isAdmin) return error(req, "Solo administradores pueden gestionar material", 403);
      const { data, error: insErr } = await supabase.from("ads").insert({ ...body, copies: 0 }).select("*");
      if (insErr) return dbError(req, "insert", insErr);
      return json(req, data || [], 201);
    }
    // ads PATCH
    if (table === "ads" && method === "PATCH") {
      if (!isAdmin) return error(req, "Solo administradores pueden editar material", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      const patch = { ...body };
      delete patch.id;
      delete patch.increment_copies;
      const { data, error: updErr } = await supabase.from("ads").update(patch).eq("id", id);
      if (updErr) return dbError(req, "update", updErr);
      return json(req, data || [], 200);
    }
    // ads DELETE
    if (table === "ads" && method === "DELETE") {
      if (!isAdmin) return error(req, "Solo administradores pueden eliminar material", 403);
      const id = resourceId || body.id;
      if (!id) return error(req, "id requerido");
      const { error: delErr } = await supabase.from("ads").delete().eq("id", id);
      if (delErr) return dbError(req, "delete", delErr);
      return json(req, { ok: true }, 200);
    }
    // settings PATCH
    if (table === "settings" && method === "PATCH") {
      if (!isAdmin) return error(req, "Solo administradores pueden editar configuracion", 403);
      const { key, value } = body;
      if (!key) return error(req, "key requerido");
      const { data, error: updErr } = await supabase.from("settings").upsert({ key, value, updated_at: new Date().toISOString() }).select("*");
      if (updErr) return dbError(req, "update", updErr);
      return json(req, data || [], 200);
    }
    return error(req, "Ruta no encontrada: [" + path + "] method=" + method, 404);
  }
  return error(req, "Ruta no encontrada FINAL path=[" + path + "] method=" + method, 404);
  } catch (e) {
    return error(req, "EXCEPCION: " + (e && e.message ? e.message : String(e)), 500);
  }
});
