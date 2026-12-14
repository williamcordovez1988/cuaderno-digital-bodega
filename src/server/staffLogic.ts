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

function normalizeStaffRole(role?: string | null): 'administrador' | 'cajero' {
  const r = (role || '').trim().toLowerCase();
  return r === 'administrador' || r === 'admin' || r === 'gerente'
    ? 'administrador'
    : 'cajero';
}

function isProtectedOwnerRole(role?: string | null): boolean {
  const r = (role || '').trim().toLowerCase();
  return r === 'dueño' || r === 'dueno' || r === 'super_admin';
}

export interface ManageStaffBody {
  action?: 'create' | 'update_role' | 'delete';
  orgId?: string;
  nombre?: string;
  email?: string;
  password?: string;
  rol?: string;
  targetUid?: string;
}

/**
 * Verifies caller is either Super Admin or the Owner of `orgId`.
 */
async function authorizeOrgManager(
  callerUid: string,
  callerEmail: string | undefined,
  orgId: string
): Promise<{ authorized: boolean; orgData?: Record<string, any>; reason?: string }> {
  const adminDb = getAdminDb()!;
  const orgSnap = await adminDb.collection('organizations').doc(orgId).get();
  const orgData = orgSnap.exists ? orgSnap.data() : undefined;

  if (isSuperAdminEmail(callerEmail)) {
    return { authorized: true, orgData };
  }

  if (orgData?.ownerId === callerUid) {
    return { authorized: true, orgData };
  }

  const [profSnap, userSnap] = await Promise.all([
    adminDb.collection('profiles').doc(callerUid).get(),
    adminDb.collection('users').doc(callerUid).get(),
  ]);

  const profData = profSnap.exists ? profSnap.data() : undefined;
  const userData = userSnap.exists ? userSnap.data() : undefined;

  const callerOrgId =
    profData?.organization_id ||
    profData?.organizationId ||
    userData?.organization_id ||
    userData?.organizationId ||
    '';
  const callerRole = (profData?.rol || userData?.rol || userData?.role || '').toString().toLowerCase();

  if (
    callerOrgId === orgId &&
    (callerRole === 'dueño' || callerRole === 'dueno' || callerRole === 'super_admin')
  ) {
    return { authorized: true, orgData };
  }

  return {
    authorized: false,
    reason: 'Solo el dueño de la bodega o el Super Admin pueden gestionar colaboradores.',
  };
}

/**
 * Removes legacy `user-emp-...` docs and empty auto-created organizations belonging to a collaborator.
 */
async function cleanupLegacyAndEmptyOrgForEmail(
  cleanEmail: string,
  realUid: string,
  targetOrgId: string
): Promise<void> {
  const adminDb = getAdminDb()!;

  const [profByEmail, usersByEmail, orgsByOwner] = await Promise.all([
    adminDb.collection('profiles').where('email', '==', cleanEmail).get(),
    adminDb.collection('users').where('email', '==', cleanEmail).get(),
    adminDb.collection('organizations').where('ownerId', '==', realUid).get(),
  ]);

  const deletions: Promise<any>[] = [];

  for (const docSnap of profByEmail.docs) {
    if (docSnap.id !== realUid || docSnap.id.startsWith('user-emp-')) {
      deletions.push(docSnap.ref.delete().catch(() => {}));
    }
  }

  for (const docSnap of usersByEmail.docs) {
    if (docSnap.id !== realUid || docSnap.id.startsWith('user-emp-')) {
      deletions.push(docSnap.ref.delete().catch(() => {}));
    }
  }

  // Clean up any empty auto-created organization for this collaborator
  for (const orgDoc of orgsByOwner.docs) {
    if (orgDoc.id === targetOrgId) continue;
    const [prodSnap, salesSnap] = await Promise.all([
      adminDb.collection('products').where('organization_id', '==', orgDoc.id).limit(1).get(),
      adminDb.collection('sales').where('organization_id', '==', orgDoc.id).limit(1).get(),
    ]);
    if (prodSnap.empty && salesSnap.empty) {
      deletions.push(orgDoc.ref.delete().catch(() => {}));
      deletions.push(adminDb.collection('settings').doc(orgDoc.id).delete().catch(() => {}));
    }
  }

  await Promise.all(deletions);
}

export async function handleManageStaffUser(
  body: ManageStaffBody,
  authHeader?: string | null
) {
  if (!isAdminSdkConfigured()) {
    return {
      status: 501,
      body: {
        ok: false,
        requiresAdminSdk: true,
        error:
          'FIREBASE_SERVICE_ACCOUNT_JSON no está configurado en el servidor. Configúralo para crear colaboradores en Firebase Authentication.',
      },
    };
  }

  const decoded = await verifyBearerToken(authHeader);
  if (!decoded) {
    return {
      status: 401,
      body: { ok: false, error: 'Sesión no autorizada. Inicia sesión nuevamente.' },
    };
  }

  const orgId = (body.orgId || '').trim();
  if (!orgId) {
    return { status: 400, body: { ok: false, error: 'Falta el ID de la bodega (orgId).' } };
  }

  const authCheck = await authorizeOrgManager(decoded.uid, decoded.email, orgId);
  if (!authCheck.authorized) {
    return { status: 403, body: { ok: false, error: authCheck.reason } };
  }

  const adminAuth = getAdminAuth()!;
  const adminDb = getAdminDb()!;
  const action = body.action || 'create';
  const nowIso = new Date().toISOString();

  // -------------------------------------------------------------------------
  // CREATE OR UPDATE COLLABORATOR
  // -------------------------------------------------------------------------
  if (action === 'create') {
    const cleanEmail = (body.email || '').trim().toLowerCase();
    const cleanName = (body.nombre || '').trim();
    const cleanPassword = (body.password || '').trim();
    const roleAssigned = normalizeStaffRole(body.rol);

    if (!cleanEmail || !cleanEmail.includes('@')) {
      return { status: 400, body: { ok: false, error: 'Ingresa un correo electrónico válido.' } };
    }
    if (!cleanName) {
      return { status: 400, body: { ok: false, error: 'Ingresa el nombre del colaborador.' } };
    }
    if (isSuperAdminEmail(cleanEmail)) {
      return {
        status: 403,
        body: { ok: false, error: 'No se puede modificar el rol del Super Admin como colaborador.' },
      };
    }
    if (authCheck.orgData?.ownerEmail?.toLowerCase() === cleanEmail) {
      return {
        status: 400,
        body: { ok: false, error: 'Este correo ya pertenece al dueño de la bodega.' },
      };
    }

    try {
      let authUser: any = null;
      try {
        authUser = await adminAuth.getUserByEmail(cleanEmail);
      } catch {
        authUser = null;
      }

      if (!authUser) {
        if (!cleanPassword || cleanPassword.length < 6) {
          return {
            status: 400,
            body: { ok: false, error: 'La contraseña inicial debe tener al menos 6 caracteres.' },
          };
        }
        authUser = await adminAuth.createUser({
          email: cleanEmail,
          password: cleanPassword,
          displayName: cleanName,
          emailVerified: true,
        });
      } else {
        // Check that this user doesn't own a separate active bodega with real data
        const existingOrgs = await adminDb
          .collection('organizations')
          .where('ownerId', '==', authUser.uid)
          .get();
        for (const existingOrg of existingOrgs.docs) {
          if (existingOrg.id !== orgId) {
            const [hasProd, hasSales] = await Promise.all([
              adminDb.collection('products').where('organization_id', '==', existingOrg.id).limit(1).get(),
              adminDb.collection('sales').where('organization_id', '==', existingOrg.id).limit(1).get(),
            ]);
            if (!hasProd.empty || !hasSales.empty) {
              return {
                status: 409,
                body: {
                  ok: false,
                  error:
                    'Este correo ya es dueño de otra bodega activa con productos o ventas registradas.',
                },
              };
            }
          }
        }

        const authUpdates: { password?: string; displayName?: string } = {
          displayName: cleanName,
        };
        if (cleanPassword.length >= 6) {
          authUpdates.password = cleanPassword;
        }
        authUser = await adminAuth.updateUser(authUser.uid, authUpdates);
      }

      const uid = authUser.uid;
      const existingProfSnap = await adminDb.collection('profiles').doc(uid).get();
      const createdAt = existingProfSnap.exists
        ? (existingProfSnap.data()?.fecha_creacion || nowIso)
        : nowIso;

      const profileDoc = {
        id: uid,
        user_id: uid,
        organization_id: orgId,
        organizationId: orgId,
        rol: roleAssigned,
        role: roleAssigned,
        nombre: cleanName,
        email: cleanEmail,
        fecha_creacion: createdAt,
        updatedAt: nowIso,
      };

      const userDoc = {
        uid,
        id: uid,
        email: cleanEmail,
        displayName: cleanName,
        nombre: cleanName,
        organization_id: orgId,
        organizationId: orgId,
        rol: roleAssigned,
        role: roleAssigned,
        createdAt,
        updatedAt: nowIso,
      };

      await Promise.all([
        adminDb.collection('profiles').doc(uid).set(profileDoc),
        adminDb.collection('users').doc(uid).set(userDoc, { merge: true }),
        cleanupLegacyAndEmptyOrgForEmail(cleanEmail, uid, orgId),
      ]);

      return {
        status: 200,
        body: {
          ok: true,
          profile: profileDoc,
        },
      };
    } catch (err: any) {
      console.error('[staffLogic:create] error:', err);
      return {
        status: 500,
        body: { ok: false, error: err?.message || 'Error al registrar colaborador.' },
      };
    }
  }

  // -------------------------------------------------------------------------
  // UPDATE COLLABORATOR ROLE
  // -------------------------------------------------------------------------
  if (action === 'update_role') {
    const targetUidInput = (body.targetUid || '').trim();
    const cleanEmail = (body.email || '').trim().toLowerCase();
    const roleAssigned = normalizeStaffRole(body.rol);

    if (!targetUidInput && !cleanEmail) {
      return { status: 400, body: { ok: false, error: 'Se requiere targetUid o email.' } };
    }

    try {
      let realUid = targetUidInput;
      let resolvedEmail = cleanEmail;

      // Resolve legacy user-emp-... ID to real Firebase Auth UID if email is known
      if ((!realUid || realUid.startsWith('user-emp-')) && resolvedEmail) {
        try {
          const authUser = await adminAuth.getUserByEmail(resolvedEmail);
          realUid = authUser.uid;
        } catch {
          // keep targetUidInput if no auth user
        }
      }

      const targetProfSnap = await adminDb.collection('profiles').doc(realUid).get();
      const targetProfData = targetProfSnap.exists ? targetProfSnap.data() : null;
      if (!resolvedEmail && targetProfData?.email) {
        resolvedEmail = String(targetProfData.email).trim().toLowerCase();
      }

      if (
        isSuperAdminEmail(resolvedEmail) ||
        realUid === authCheck.orgData?.ownerId ||
        isProtectedOwnerRole(targetProfData?.rol)
      ) {
        return {
          status: 403,
          body: {
            ok: false,
            error: 'No se puede cambiar el rol del Dueño ni del Super Admin.',
          },
        };
      }

      const updates = {
        organization_id: orgId,
        organizationId: orgId,
        rol: roleAssigned,
        role: roleAssigned,
        updatedAt: nowIso,
      };

      await Promise.all([
        adminDb.collection('profiles').doc(realUid).set(
          {
            id: realUid,
            user_id: realUid,
            nombre: targetProfData?.nombre || body.nombre || 'Colaborador',
            email: resolvedEmail,
            fecha_creacion: targetProfData?.fecha_creacion || nowIso,
            ...updates,
          },
          { merge: true }
        ),
        adminDb.collection('users').doc(realUid).set(
          {
            uid: realUid,
            id: realUid,
            email: resolvedEmail,
            ...updates,
          },
          { merge: true }
        ),
      ]);

      if (targetUidInput && targetUidInput !== realUid) {
        await adminDb.collection('profiles').doc(targetUidInput).delete().catch(() => {});
      }

      return {
        status: 200,
        body: { ok: true, uid: realUid, rol: roleAssigned },
      };
    } catch (err: any) {
      console.error('[staffLogic:update_role] error:', err);
      return {
        status: 500,
        body: { ok: false, error: err?.message || 'Error al actualizar el rol.' },
      };
    }
  }

  // -------------------------------------------------------------------------
  // DELETE / REVOKE COLLABORATOR
  // -------------------------------------------------------------------------
  if (action === 'delete') {
    const targetUid = (body.targetUid || '').trim();
    const cleanEmail = (body.email || '').trim().toLowerCase();

    if (!targetUid && !cleanEmail) {
      return { status: 400, body: { ok: false, error: 'Se requiere targetUid o email.' } };
    }

    try {
      const targetProfSnap = targetUid
        ? await adminDb.collection('profiles').doc(targetUid).get()
        : null;
      const targetProfData = targetProfSnap && targetProfSnap.exists ? targetProfSnap.data() : null;
      const resolvedEmail = (cleanEmail || targetProfData?.email || '').toString().trim().toLowerCase();

      if (
        isSuperAdminEmail(resolvedEmail) ||
        targetUid === authCheck.orgData?.ownerId ||
        isProtectedOwnerRole(targetProfData?.rol)
      ) {
        return {
          status: 403,
          body: {
            ok: false,
            error: 'No se puede eliminar al Dueño ni al Super Admin de la bodega.',
          },
        };
      }

      const deletions: Promise<any>[] = [];
      if (targetUid) {
        deletions.push(adminDb.collection('profiles').doc(targetUid).delete().catch(() => {}));
        deletions.push(adminDb.collection('users').doc(targetUid).delete().catch(() => {}));
      }

      if (resolvedEmail) {
        const [profByEmail, usersByEmail] = await Promise.all([
          adminDb.collection('profiles').where('email', '==', resolvedEmail).get(),
          adminDb.collection('users').where('email', '==', resolvedEmail).get(),
        ]);
        for (const d of profByEmail.docs) {
          if (d.data()?.organization_id === orgId && !isProtectedOwnerRole(d.data()?.rol)) {
            deletions.push(d.ref.delete().catch(() => {}));
          }
        }
        for (const d of usersByEmail.docs) {
          if (
            (d.data()?.organization_id === orgId || d.data()?.organizationId === orgId) &&
            !isProtectedOwnerRole(d.data()?.rol || d.data()?.role)
          ) {
            deletions.push(d.ref.delete().catch(() => {}));
          }
        }

        // Disable / delete Firebase Auth user only if they have no other active organization
        try {
          const authUser = await adminAuth.getUserByEmail(resolvedEmail);
          if (authUser && !isSuperAdminEmail(authUser.email)) {
            const otherProfs = await adminDb.collection('profiles').doc(authUser.uid).get();
            if (!otherProfs.exists || otherProfs.data()?.organization_id === orgId) {
              deletions.push(adminDb.collection('profiles').doc(authUser.uid).delete().catch(() => {}));
              deletions.push(adminDb.collection('users').doc(authUser.uid).delete().catch(() => {}));
              deletions.push(adminAuth.deleteUser(authUser.uid).catch(() => {}));
            }
          }
        } catch {
          // no Auth user found
        }
      }

      await Promise.all(deletions);
      return { status: 200, body: { ok: true } };
    } catch (err: any) {
      console.error('[staffLogic:delete] error:', err);
      return {
        status: 500,
        body: { ok: false, error: err?.message || 'Error al eliminar colaborador.' },
      };
    }
  }

  return { status: 400, body: { ok: false, error: 'Acción no válida.' } };
}
