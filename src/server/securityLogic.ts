import { generateSecret, generateURI, verify } from 'otplib';
import QRCode from 'qrcode';
import crypto from 'crypto';
import {
  getAdminAuth,
  getAdminDb,
  isAdminSdkConfigured,
  verifyBearerToken,
} from './firebaseAdmin.ts';

const SUPER_ADMIN_EMAILS = [
  'williamcordovezcn@gmail.com',
  'williamcordovez@gmail.com',
];

function isSuperAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  return SUPER_ADMIN_EMAILS.includes(email.trim().toLowerCase());
}

export function generateTemporaryPassword(length = 10): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%';
  const all = upper + lower + digits + symbols;

  const chars = [
    upper[crypto.randomInt(upper.length)],
    lower[crypto.randomInt(lower.length)],
    digits[crypto.randomInt(digits.length)],
    symbols[crypto.randomInt(symbols.length)],
  ];

  for (let i = chars.length; i < length; i++) {
    chars.push(all[crypto.randomInt(all.length)]);
  }

  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }

  return chars.join('');
}

export function generateBackupCodes(count = 6): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const part1 = crypto.randomBytes(2).toString('hex').toUpperCase();
    const part2 = crypto.randomBytes(2).toString('hex').toUpperCase();
    codes.push(`${part1}-${part2}`);
  }
  return codes;
}

export async function generateTotpSetup(email: string, issuer = 'Cuaderno Digital') {
  const secret = generateSecret();
  const otpauthUri = generateURI({
    issuer,
    label: email || 'usuario@cuadernodigital.app',
    secret,
  });
  const qrDataUrl = await QRCode.toDataURL(otpauthUri, {
    width: 240,
    margin: 2,
  });
  const backupCodes = generateBackupCodes(6);
  return { secret, otpauthUri, qrDataUrl, backupCodes };
}

export async function verifyTotpCode(secret: string, token: string): Promise<boolean> {
  const cleanToken = (token || '').replace(/\s+/g, '').trim();
  if (!/^\d{6}$/.test(cleanToken)) return false;

  try {
    const res = await verify({
      secret,
      token: cleanToken,
      epochTolerance: 30,
    });
    return Boolean(res?.valid);
  } catch {
    return false;
  }
}

async function sendEmailViaResend(to: string, subject: string, html: string): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return false;

  const from = process.env.EMAIL_FROM || 'Cuaderno Digital <no-reply@cuadernodigital.app>';
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from, to: [to], subject, html }),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

async function notifyMakeWebhook(payload: Record<string, unknown>): Promise<boolean> {
  const url = process.env.MAKE_TEMP_PASSWORD_WEBHOOK_URL;
  if (!url) return false;

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

/**
 * Super Admin assigns/resets a provisional password for a bodega owner
 * and marks mustChangePassword: true.
 */
export async function handleAdminResetTempPassword(
  body: {
    email?: string;
    uid?: string;
    orgId?: string;
    customPassword?: string;
  },
  authHeader?: string | null
) {
  if (!isAdminSdkConfigured()) {
    return {
      status: 501,
      body: {
        ok: false,
        requiresAdminSdk: true,
        error:
          'FIREBASE_SERVICE_ACCOUNT_JSON no está configurado en el servidor. Configura la cuenta de servicio de Firebase para emitir contraseñas provisionales desde Firebase Auth.',
      },
    };
  }

  const decoded = await verifyBearerToken(authHeader);
  if (!decoded || !isSuperAdminEmail(decoded.email)) {
    return {
      status: 403,
      body: {
        ok: false,
        error: 'Acceso denegado: solo el Super Admin puede generar contraseñas provisionales administrativas.',
      },
    };
  }

  const adminAuth = getAdminAuth()!;
  const adminDb = getAdminDb()!;

  const cleanEmail = (body.email || '').trim().toLowerCase();
  if (!cleanEmail && !body.uid) {
    return { status: 400, body: { ok: false, error: 'Se requiere email o uid del usuario.' } };
  }

  const tempPassword =
    body.customPassword && body.customPassword.trim().length >= 6
      ? body.customPassword.trim()
      : generateTemporaryPassword(10);

  let targetUid = body.uid || '';
  let userEmail = cleanEmail;

  try {
    let authUser;
    if (targetUid) {
      try {
        authUser = await adminAuth.getUser(targetUid);
      } catch {
        authUser = null;
      }
    }
    if (!authUser && cleanEmail) {
      try {
        authUser = await adminAuth.getUserByEmail(cleanEmail);
      } catch {
        authUser = null;
      }
    }

    if (authUser) {
      targetUid = authUser.uid;
      userEmail = authUser.email || cleanEmail;
      await adminAuth.updateUser(targetUid, { password: tempPassword });
    } else if (cleanEmail) {
      const created = await adminAuth.createUser({
        email: cleanEmail,
        password: tempPassword,
        emailVerified: true,
      });
      targetUid = created.uid;
    }

    const nowIso = new Date().toISOString();
    const flags = {
      mustChangePassword: true,
      tempPasswordAssignedAt: nowIso,
      updatedAt: nowIso,
    };

    await Promise.all([
      adminDb.collection('users').doc(targetUid).set(flags, { merge: true }),
      adminDb.collection('profiles').doc(targetUid).set(flags, { merge: true }),
    ]);

    return {
      status: 200,
      body: {
        ok: true,
        uid: targetUid,
        email: userEmail,
        tempPassword,
        mustChangePassword: true,
      },
    };
  } catch (err: any) {
    return {
      status: 500,
      body: { ok: false, error: err?.message || 'Error generando contraseña provisional.' },
    };
  }
}

/**
 * Self-service forgot-password endpoint for provisional password dispatch.
 * Generates a temporary password, updates Firebase Auth, sets mustChangePassword: true,
 * and dispatches it via Resend email and/or Make.com WhatsApp webhook.
 */
export async function handleRequestTempPassword(body: {
  email?: string;
  channel?: 'email' | 'whatsapp' | 'auto';
}) {
  const cleanEmail = (body.email || '').trim().toLowerCase();
  if (!cleanEmail) {
    return { status: 400, body: { ok: false, error: 'Ingresa tu correo electrónico.' } };
  }

  if (!isAdminSdkConfigured()) {
    return {
      status: 501,
      body: {
        ok: false,
        requiresAdminSdk: true,
        error:
          'El servidor no tiene configurado FIREBASE_SERVICE_ACCOUNT_JSON. Usa la opción "Enviar enlace al correo" o contacta al Administrador para obtener una contraseña provisional.',
      },
    };
  }

  const adminAuth = getAdminAuth()!;
  const adminDb = getAdminDb()!;

  try {
    let authUser;
    try {
      authUser = await adminAuth.getUserByEmail(cleanEmail);
    } catch {
      authUser = null;
    }

    if (!authUser) {
      return {
        status: 404,
        body: { ok: false, error: 'No encontramos una cuenta registrada con ese correo electrónico.' },
      };
    }

    const profileSnap = await adminDb.collection('profiles').doc(authUser.uid).get();
    const profileData = profileSnap.exists ? profileSnap.data() : {};
    const userPhone = (profileData?.telefono || profileData?.phone || '').toString();
    const userName = (profileData?.nombre || authUser.displayName || 'Usuario').toString();

    const tempPassword = generateTemporaryPassword(10);
    const nowIso = new Date().toISOString();

    const hasEmailProvider = Boolean(process.env.RESEND_API_KEY);
    const hasMakeWebhook = Boolean(process.env.MAKE_TEMP_PASSWORD_WEBHOOK_URL);

    if (!hasEmailProvider && !hasMakeWebhook) {
      return {
        status: 501,
        body: {
          ok: false,
          noDeliveryChannel: true,
          error:
            'No hay un canal de envío automático configurado (RESEND_API_KEY o MAKE_TEMP_PASSWORD_WEBHOOK_URL). Usa la opción "Enlace por correo" o solicita una clave provisional al Administrador.',
        },
      };
    }

    await adminAuth.updateUser(authUser.uid, { password: tempPassword });
    const flags = {
      mustChangePassword: true,
      tempPasswordAssignedAt: nowIso,
      updatedAt: nowIso,
    };

    await Promise.all([
      adminDb.collection('users').doc(authUser.uid).set(flags, { merge: true }),
      adminDb.collection('profiles').doc(authUser.uid).set(flags, { merge: true }),
    ]);

    let sentByEmail = false;
    let sentByWhatsapp = false;

    if (hasEmailProvider && (body.channel === 'email' || body.channel === 'auto' || !body.channel)) {
      sentByEmail = await sendEmailViaResend(
        cleanEmail,
        'Tu contraseña provisional - Cuaderno Digital',
        `
          <div style="font-family: sans-serif; color: #111c2d; max-width: 520px; margin: 0 auto;">
            <h2>Hola ${userName},</h2>
            <p>Has solicitado una <strong>contraseña provisional</strong> para ingresar a <strong>Cuaderno Digital</strong>:</p>
            <div style="background: #FAF8F5; border: 1px solid #dbc2b0; border-radius: 12px; padding: 16px; font-size: 18px; font-weight: bold; letter-spacing: 1px; text-align: center;">
              ${tempPassword}
            </div>
            <p style="margin-top: 16px; font-size: 13px; color: #554336;">
              Por tu seguridad, el sistema te pedirá cambiar esta contraseña inmediatamente al iniciar sesión.
            </p>
          </div>
        `
      );
    }

    if (hasMakeWebhook && (body.channel === 'whatsapp' || body.channel === 'auto' || !sentByEmail)) {
      sentByWhatsapp = await notifyMakeWebhook({
        event: 'temp_password_requested',
        email: cleanEmail,
        name: userName,
        phone: userPhone,
        tempPassword,
        timestamp: nowIso,
      });
    }

    if (!sentByEmail && !sentByWhatsapp) {
      return {
        status: 502,
        body: {
          ok: false,
          error: 'No se pudo entregar la contraseña provisional por los canales configurados. Intenta con el enlace por correo.',
        },
      };
    }

    return {
      status: 200,
      body: {
        ok: true,
        sentByEmail,
        sentByWhatsapp,
        message: sentByWhatsapp && !sentByEmail
          ? 'Te enviamos una contraseña provisional por WhatsApp. Al ingresar deberás cambiarla.'
          : 'Te enviamos una contraseña provisional a tu correo. Al ingresar deberás cambiarla.',
      },
    };
  } catch (err: any) {
    return {
      status: 500,
      body: { ok: false, error: err?.message || 'Error procesando solicitud de clave provisional.' },
    };
  }
}

/**
 * Unified 2FA API handler (setup QR, enable, disable, verify)
 */
export async function handleTwoFactorAction(
  body: {
    action?: 'setup' | 'verify-enable' | 'verify-login' | 'disable';
    email?: string;
    token?: string;
    backupCode?: string;
    secret?: string;
  },
  authHeader?: string | null
) {
  const action = body.action;

  if (action === 'setup') {
    const email = (body.email || 'usuario@cuadernodigital.app').trim();
    const setup = await generateTotpSetup(email);
    return { status: 200, body: { ok: true, ...setup } };
  }

  if (action === 'verify-login' || action === 'verify-enable' || action === 'disable') {
    if (action === 'verify-enable' && body.secret) {
      const valid = await verifyTotpCode(body.secret, body.token || '');
      if (!valid) {
        return { status: 400, body: { ok: false, error: 'Código de 6 dígitos inválido o expirado.' } };
      }

      if (isAdminSdkConfigured() && authHeader) {
        const decoded = await verifyBearerToken(authHeader);
        if (decoded) {
          const adminDb = getAdminDb()!;
          const backupCodes = generateBackupCodes(6);
          const nowIso = new Date().toISOString();
          await Promise.all([
            adminDb.collection('user_security').doc(decoded.uid).set(
              {
                uid: decoded.uid,
                twoFactorEnabled: true,
                twoFactorMethod: 'totp',
                twoFactorSecret: body.secret,
                backupCodes,
                updatedAt: nowIso,
              },
              { merge: true }
            ),
            adminDb.collection('profiles').doc(decoded.uid).set(
              { twoFactorEnabled: true, twoFactorMethod: 'totp', updatedAt: nowIso },
              { merge: true }
            ),
            adminDb.collection('users').doc(decoded.uid).set(
              { twoFactorEnabled: true, twoFactorMethod: 'totp', updatedAt: nowIso },
              { merge: true }
            ),
          ]);
          return { status: 200, body: { ok: true, backupCodes } };
        }
      }

      return { status: 200, body: { ok: true } };
    }

    if (action === 'verify-login') {
      if (body.secret) {
        const valid = await verifyTotpCode(body.secret, body.token || '');
        return {
          status: valid ? 200 : 400,
          body: valid
            ? { ok: true }
            : { ok: false, error: 'Código del autenticador incorrecto.' },
        };
      }

      if (isAdminSdkConfigured() && authHeader) {
        const decoded = await verifyBearerToken(authHeader);
        if (!decoded) {
          return { status: 401, body: { ok: false, error: 'Token de sesión inválido.' } };
        }
        const adminDb = getAdminDb()!;
        const secSnap = await adminDb.collection('user_security').doc(decoded.uid).get();
        if (!secSnap.exists || !secSnap.data()?.twoFactorSecret) {
          return { status: 400, body: { ok: false, error: '2FA no está configurado para esta cuenta.' } };
        }
        const secData = secSnap.data()!;
        if (body.backupCode) {
          const cleanCode = body.backupCode.trim().toUpperCase();
          const codes: string[] = Array.isArray(secData.backupCodes) ? secData.backupCodes : [];
          if (codes.includes(cleanCode)) {
            await adminDb.collection('user_security').doc(decoded.uid).update({
              backupCodes: codes.filter((c) => c !== cleanCode),
              updatedAt: new Date().toISOString(),
            });
            return { status: 200, body: { ok: true, usedBackupCode: true } };
          }
          return { status: 400, body: { ok: false, error: 'Código de respaldo inválido.' } };
        }

        const valid = await verifyTotpCode(secData.twoFactorSecret, body.token || '');
        return {
          status: valid ? 200 : 400,
          body: valid
            ? { ok: true }
            : { ok: false, error: 'Código de 6 dígitos incorrecto o expirado.' },
        };
      }
    }

    if (action === 'disable' && isAdminSdkConfigured() && authHeader) {
      const decoded = await verifyBearerToken(authHeader);
      if (!decoded) {
        return { status: 401, body: { ok: false, error: 'Sesión no autorizada.' } };
      }
      const adminDb = getAdminDb()!;
      const secSnap = await adminDb.collection('user_security').doc(decoded.uid).get();
      const secData = secSnap.exists ? secSnap.data() : null;
      if (secData?.twoFactorSecret) {
        const valid = await verifyTotpCode(secData.twoFactorSecret, body.token || '');
        if (!valid) {
          return { status: 400, body: { ok: false, error: 'Ingresa un código válido de tu autenticador para desactivar el 2FA.' } };
        }
      }
      const nowIso = new Date().toISOString();
      await Promise.all([
        adminDb.collection('user_security').doc(decoded.uid).set(
          { twoFactorEnabled: false, twoFactorSecret: '', backupCodes: [], updatedAt: nowIso },
          { merge: true }
        ),
        adminDb.collection('profiles').doc(decoded.uid).set(
          { twoFactorEnabled: false, updatedAt: nowIso },
          { merge: true }
        ),
        adminDb.collection('users').doc(decoded.uid).set(
          { twoFactorEnabled: false, updatedAt: nowIso },
          { merge: true }
        ),
      ]);
      return { status: 200, body: { ok: true } };
    }
  }

  return { status: 400, body: { ok: false, error: 'Acción 2FA no válida.' } };
}
