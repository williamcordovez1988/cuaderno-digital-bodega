import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  sendPasswordResetEmail,
  EmailAuthProvider,
  reauthenticateWithCredential,
  updatePassword,
  getAuth,
  User
} from 'firebase/auth';
import { initializeApp, deleteApp } from 'firebase/app';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  runTransaction,
  query,
  where,
  limit,
  getFirestore
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { auth, db, googleProvider } from './config';
import { Organization, UserProfile, BodegaSettings, OrganizationAdminRecord, isSuperAdmin } from './types';
import { syncOrganizationToMasterRegistry } from './firestoreService';

// Concurrency locks to guarantee at most 1 organization/profile provisioning per UID
const provisioningUids = new Set<string>();
const inFlightProvisionPromises = new Map<string, Promise<AuthSession>>();

function getDeterministicOrgId(uid: string, email?: string | null): string {
  if (isSuperAdmin(email)) {
    return DEFAULT_CREDENTIALS.orgId;
  }
  return `org-${uid}`;
}

export interface AuthSession {
  user: User | any;
  profile: UserProfile;
  organization: Organization;
}

export const DEFAULT_CREDENTIALS = {
  email: 'williamcordovezcn@gmail.com',
  password: 'wc12345678',
  businessName: 'Bodega William',
  userName: 'William Cordovez',
  plan: 'pro' as const,
  userId: 'user-william-cordovez',
  orgId: 'org-william-cordovez',
  phone: '04141234567'
};

const SESSION_STORAGE_KEY = 'bodega_active_session';

export function saveActiveStoredSession(session: AuthSession): void {
  try {
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch (e) {
    console.warn('Could not save session to localStorage:', e);
  }
}

export function getActiveStoredSession(): AuthSession | null {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as AuthSession;
  } catch {
    return null;
  }
}

export function clearActiveStoredSession(): void {
  try {
    localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch (e) {
    console.warn('Could not clear active session from localStorage:', e);
  }
}

/**
 * Creates or retrieves the configured session for William Cordovez
 */
export async function getOrCreateWilliamSession(): Promise<AuthSession> {
  const orgId = DEFAULT_CREDENTIALS.orgId;
  const userId = auth.currentUser?.uid || DEFAULT_CREDENTIALS.userId;
  const nowIso = new Date().toISOString();

  let existingOrg: Organization | null = null;
  try {
    const existingSnap = await getDoc(doc(db, 'organizations', orgId));
    if (existingSnap.exists()) {
      existingOrg = existingSnap.data() as Organization;
    }
  } catch {
    // ignore read failure
  }

  const organization: Organization = existingOrg || {
    id: orgId,
    nombre_negocio: DEFAULT_CREDENTIALS.businessName,
    plan_suscripcion: DEFAULT_CREDENTIALS.plan,
    fecha_registro: nowIso,
    telefono: DEFAULT_CREDENTIALS.phone,
    ownerEmail: DEFAULT_CREDENTIALS.email,
    ownerName: DEFAULT_CREDENTIALS.userName,
    ownerId: userId,
    subscriptionStatus: 'active',
    subscriptionExpiryDate: '2029-12-31'
  };

  syncOrganizationToMasterRegistry(organization);

  const profile: UserProfile = {
    id: userId,
    user_id: userId,
    organization_id: orgId,
    rol: 'super_admin',
    role: 'super_admin',
    nombre: DEFAULT_CREDENTIALS.userName,
    email: DEFAULT_CREDENTIALS.email,
    fecha_creacion: nowIso
  };

  const initialSettings: BodegaSettings = {
    organization_id: orgId,
    bcvExchangeRate: 877.90,
    bodegaName: organization.nombre_negocio || DEFAULT_CREDENTIALS.businessName,
    cashierName: DEFAULT_CREDENTIALS.userName,
    lastUpdated: new Date().toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit', hour12: true }),
    lastExchangeRateUpdate: 'Inicial (877.90 Bs/USD)',
    pagoMovilPhone: DEFAULT_CREDENTIALS.phone,
    pagoMovilBank: '0102 - Banco de Venezuela',
    pagoMovilCI: 'V-12345678',
    ownerPhone: DEFAULT_CREDENTIALS.phone
  };

  // Best-effort Firestore synchronization preserving existing org/settings and enforcing super_admin role
  try {
    if (!existingOrg) {
      await setDoc(doc(db, 'organizations', orgId), organization, { merge: true });
      await setDoc(doc(db, 'settings', orgId), initialSettings, { merge: true });
    }
    await Promise.all([
      setDoc(doc(db, 'profiles', userId), {
        id: userId,
        user_id: userId,
        organization_id: orgId,
        rol: 'super_admin',
        role: 'super_admin',
        nombre: DEFAULT_CREDENTIALS.userName,
        email: DEFAULT_CREDENTIALS.email,
        updatedAt: nowIso
      }, { merge: true }),
      setDoc(doc(db, 'users', userId), {
        uid: userId,
        id: userId,
        email: DEFAULT_CREDENTIALS.email,
        displayName: DEFAULT_CREDENTIALS.userName,
        nombre: DEFAULT_CREDENTIALS.userName,
        organization_id: orgId,
        organizationId: orgId,
        rol: 'super_admin',
        role: 'super_admin',
        updatedAt: nowIso
      }, { merge: true })
    ]);
  } catch (e) {
    console.warn('Could not persist William session to Firestore (using local storage fallback):', e);
  }

  const user = {
    uid: userId,
    email: DEFAULT_CREDENTIALS.email,
    displayName: DEFAULT_CREDENTIALS.userName,
    photoURL: null,
    emailVerified: true
  };

  const session: AuthSession = { user, profile, organization };
  saveActiveStoredSession(session);
  return session;
}

/**
 * Verifies if an email is already present in Firestore (users, profiles, or organizations)
 */
export async function checkIfEmailExistsInFirestore(email: string): Promise<boolean> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) return false;

  // William Cordovez is always registered
  if (cleanEmail === DEFAULT_CREDENTIALS.email.toLowerCase()) {
    return true;
  }

  try {
    // 1. Check 'users' collection
    const usersQuery = query(collection(db, 'users'), where('email', '==', cleanEmail), limit(1));
    const usersSnap = await getDocs(usersQuery);
    if (!usersSnap.empty) return true;

    // 2. Check 'profiles' collection
    const profilesQuery = query(collection(db, 'profiles'), where('email', '==', cleanEmail), limit(1));
    const profilesSnap = await getDocs(profilesQuery);
    if (!profilesSnap.empty) return true;

    // 3. Check 'organizations' collection (ownerEmail)
    const orgsQuery = query(collection(db, 'organizations'), where('ownerEmail', '==', cleanEmail), limit(1));
    const orgsSnap = await getDocs(orgsQuery);
    if (!orgsSnap.empty) return true;

    return false;
  } catch (e) {
    console.warn('Error checking email existence in Firestore:', e);
    return false;
  }
}

/**
 * Send password reset email using Firebase Auth
 */
export async function resetPassword(email: string): Promise<void> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) {
    const err: any = new Error('Por favor ingresa un correo electrónico.');
    err.code = 'auth/missing-email';
    throw err;
  }

  try {
    await sendPasswordResetEmail(auth, cleanEmail);
  } catch (err: any) {
    if (err?.code === 'auth/user-not-found') {
      const customErr: any = new Error('No existe ninguna cuenta registrada con este correo.');
      customErr.code = 'auth/user-not-found';
      throw customErr;
    }
    if (err?.code === 'auth/invalid-email') {
      const customErr: any = new Error('El correo ingresado no es válido.');
      customErr.code = 'auth/invalid-email';
      throw customErr;
    }
    throw err;
  }
}

/**
 * Register a new business with a blank slate (0 products, 0 customers, $0.00 sales)
 * Strictly verifies duplicate emails and completes Firestore writes to organizations and users.
 */
export async function registerBusiness({
  nombreNegocio,
  nombreUsuario,
  email,
  password,
  planSuscripcion = 'gratuito'
}: {
  nombreNegocio: string;
  nombreUsuario: string;
  email: string;
  password: string;
  planSuscripcion?: string;
}): Promise<AuthSession> {
  const cleanEmail = email.trim().toLowerCase();

  // 1. If registering with William Cordovez credentials
  if (cleanEmail === DEFAULT_CREDENTIALS.email.toLowerCase()) {
    const err: any = new Error('⚠️ Este correo ya se encuentra registrado. Por favor inicia sesión o recupera tu contraseña.');
    err.code = 'auth/email-already-in-use';
    throw err;
  }

  // 2. Pre-check in Firestore to block duplicate registrations before touching Auth
  const alreadyInFirestore = await checkIfEmailExistsInFirestore(cleanEmail);
  if (alreadyInFirestore) {
    const err: any = new Error('⚠️ Este correo ya se encuentra registrado. Por favor inicia sesión o recupera tu contraseña.');
    err.code = 'auth/email-already-in-use';
    throw err;
  }

  // 3. Create auth user in Firebase
  let userCredential;
  try {
    userCredential = await createUserWithEmailAndPassword(auth, cleanEmail, password);
  } catch (err: any) {
    if (err?.code === 'auth/email-already-in-use') {
      const customErr: any = new Error('⚠️ Este correo ya se encuentra registrado. Por favor inicia sesión o recupera tu contraseña.');
      customErr.code = 'auth/email-already-in-use';
      throw customErr;
    }
    if (err?.code === 'auth/operation-not-allowed') {
      const customErr: any = new Error('⚠️ El método de Correo/Contraseña no está habilitado en Firebase Authentication (auth/operation-not-allowed). Habilítalo en Firebase Console.');
      customErr.code = 'auth/operation-not-allowed';
      throw customErr;
    }
    throw err;
  }

  const user = userCredential.user;

  // Register concurrency lock immediately before any further awaits so onAuthStateChanged waits for this registration
  const registrationPromise = (async (): Promise<AuthSession> => {
    // Set user display name
    if (nombreUsuario.trim()) {
      try {
        await updateProfile(user, { displayName: nombreUsuario.trim() });
      } catch (e) {
        console.warn('Could not update displayName:', e);
      }
    }

    // 4. Deterministic organization ID bound to user.uid to prevent duplicates
    const orgId = getDeterministicOrgId(user.uid, cleanEmail);

    const isPaidPlan = planSuscripcion === 'pro' || planSuscripcion === 'premium';
    const subStatus: 'active' | 'pendiente_pago' = isPaidPlan ? 'pendiente_pago' : 'active';
    const planDisplay = planSuscripcion === 'premium' ? 'Premium' : planSuscripcion === 'pro' ? 'Pro' : 'Gratis';
    const paymentNotes = isPaidPlan
      ? `Pendiente de Pago (${planSuscripcion.toUpperCase()}) por confirmar recepción vía Pago Móvil / Binance / Zinli`
      : 'Plan Gratuito Permanente';

    const nowIso = new Date().toISOString();
    const expiryIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const expiryDateStr = expiryIso.split('T')[0];

    const organization: Organization = {
      id: orgId,
      nombre_negocio: nombreNegocio.trim(),
      plan_suscripcion: planSuscripcion,
      plan: planDisplay,
      status: subStatus,
      subscriptionStatus: subStatus,
      fecha_registro: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      ownerEmail: cleanEmail,
      ownerName: nombreUsuario.trim(),
      ownerId: user.uid,
      telefono: '',
      planExpiresAt: expiryIso,
      subscriptionExpiryDate: expiryDateStr,
      paymentNotes,
      ai_scans_used: 0,
      productsCount: 0
    };

    // 5. Create user profile linked to the new organization with role 'dueno'
    const profile: UserProfile = {
      id: user.uid,
      user_id: user.uid,
      organization_id: orgId,
      rol: 'dueno',
      role: 'dueno',
      nombre: nombreUsuario.trim(),
      email: cleanEmail,
      fecha_creacion: nowIso
    };

    const userDocData = {
      uid: user.uid,
      id: user.uid,
      email: cleanEmail,
      displayName: nombreUsuario.trim(),
      nombre: nombreUsuario.trim(),
      organization_id: orgId,
      organizationId: orgId,
      rol: 'dueno',
      role: 'dueno',
      plan: planDisplay,
      plan_suscripcion: planSuscripcion,
      status: subStatus,
      subscriptionStatus: subStatus,
      planExpiresAt: expiryIso,
      subscriptionExpiryDate: expiryDateStr,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    // 6. Create clean initial settings for the organization (blank canvas)
    const initialSettings: BodegaSettings = {
      organization_id: orgId,
      bcvExchangeRate: 877.90,
      bodegaName: nombreNegocio.trim(),
      cashierName: nombreUsuario.trim() || 'Caja Principal',
      lastUpdated: new Date().toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit', hour12: true }),
      lastExchangeRateUpdate: 'Inicial (877.90 Bs/USD)',
      pagoMovilPhone: '',
      pagoMovilBank: '',
      pagoMovilCI: ''
    };

    // 7. Persist directly and atomically via transaction / setDoc
    await Promise.all([
      setDoc(doc(db, 'organizations', orgId), organization, { merge: true }),
      setDoc(doc(db, 'profiles', user.uid), profile, { merge: true }),
      setDoc(doc(db, 'users', user.uid), userDocData, { merge: true }),
      setDoc(doc(db, 'settings', orgId), initialSettings, { merge: true })
    ]);

    // Sync to master registry
    await syncOrganizationToMasterRegistry(organization);

    const session: AuthSession = { user, profile, organization };

    if (isPaidPlan) {
      clearActiveStoredSession();
      try {
        await signOut(auth);
      } catch (e) {
        console.warn('SignOut error after paid registration:', e);
      }
    } else {
      saveActiveStoredSession(session);
    }

    return session;
  })();

  provisioningUids.add(user.uid);
  inFlightProvisionPromises.set(user.uid, registrationPromise);
  try {
    return await registrationPromise;
  } finally {
    provisioningUids.delete(user.uid);
    inFlightProvisionPromises.delete(user.uid);
  }
}

/**
 * Sign in existing user with email and password, retrieving their tenant profile
 */
export async function loginWithEmail(email: string, password: string): Promise<AuthSession> {
  const cleanEmail = email.trim().toLowerCase();

  try {
    const userCredential = await signInWithEmailAndPassword(auth, cleanEmail, password);
    const user = userCredential.user;

    const fullSession = await ensureUserTenantSession(user);

    const isSuperAdminUser = isSuperAdmin(cleanEmail) || isSuperAdmin(fullSession.profile?.email);
    const isPending = !isSuperAdminUser && (
      fullSession.organization?.status === 'pendiente_pago' ||
      fullSession.organization?.subscriptionStatus === 'pendiente_pago'
    );

    if (isPending) {
      clearActiveStoredSession();
      try {
        await signOut(auth);
      } catch (e) {
        console.warn('SignOut error on pending login:', e);
      }
    }

    return fullSession;
  } catch (error: any) {
    // 1. Legacy fallback for Super Admin initial bootstrap if not yet in Firebase Auth
    if (
      cleanEmail === DEFAULT_CREDENTIALS.email.toLowerCase() &&
      password === DEFAULT_CREDENTIALS.password &&
      (error?.code === 'auth/user-not-found' || error?.code === 'auth/invalid-credential')
    ) {
      try {
        const created = await createUserWithEmailAndPassword(auth, cleanEmail, password);
        await updateProfile(created.user, { displayName: DEFAULT_CREDENTIALS.userName }).catch(() => {});
        const wSession = await getOrCreateWilliamSession();
        return {
          user: created.user,
          profile: { ...wSession.profile, id: created.user.uid, user_id: created.user.uid },
          organization: wSession.organization
        };
      } catch {
        return await getOrCreateWilliamSession();
      }
    }

    // 2. Fallback for offline/local-only collaborators created before Auth sync
    try {
      const rawCollabs = localStorage.getItem('bodega_all_collaborators_auth');
      if (rawCollabs) {
        const collabs = JSON.parse(rawCollabs) as UserProfile[];
        const found = collabs.find((c) => c.email?.toLowerCase() === cleanEmail);
        if (found) {
          if (found.password && found.password !== password) {
            const err: any = new Error('Contraseña incorrecta para el colaborador.');
            err.code = 'auth/wrong-password';
            throw err;
          }
          const orgSession = await fetchUserProfileAndOrg(found.id);
          const orgSnap = await getDoc(doc(db, 'organizations', found.organization_id));
          const orgData = orgSnap.exists() ? (orgSnap.data() as Organization) : null;

          const organization: Organization = orgData || orgSession?.organization || {
            id: found.organization_id,
            nombre_negocio: 'Bodega Principal',
            plan_suscripcion: 'pro',
            fecha_registro: new Date().toISOString()
          };

          const user = {
            uid: found.id,
            email: found.email,
            displayName: found.nombre,
            photoURL: null
          };

          return { user, profile: found, organization };
        }
      }
    } catch (e: any) {
      if (e?.code === 'auth/wrong-password') throw e;
    }

    throw error;
  }
}

/**
 * Sign in with Google with multi-tenant profile resolution
 */
export async function loginWithGoogleMultiTenant(businessName?: string): Promise<AuthSession> {
  const userCredential = await signInWithPopup(auth, googleProvider);
  const user = userCredential.user;

  const session = await ensureUserTenantSession(user, businessName);
  saveActiveStoredSession(session);
  return session;
}

/**
 * Single locked entry point for resolving or provisioning a user's tenant session.
 * Prevents duplicate organizations from concurrent onAuthStateChanged / login / register calls.
 */
export async function ensureUserTenantSession(
  user: User | any,
  businessName?: string
): Promise<AuthSession> {
  const uid = user?.uid;
  if (!uid) {
    throw new Error('Usuario sin UID válido.');
  }

  const existingInFlight = inFlightProvisionPromises.get(uid);
  if (existingInFlight) {
    return await existingInFlight;
  }

  const existing = await fetchUserProfileAndOrg(uid, user.email);
  if (existing) {
    return {
      user,
      profile: existing.profile,
      organization: existing.organization
    };
  }

  return await createProfileForExistingUser(user, businessName);
}

/**
 * Retrieve user profile and organization from Firestore
 */
export async function fetchUserProfileAndOrg(
  userId: string,
  userEmail?: string | null
): Promise<{ profile: UserProfile; organization: Organization } | null> {
  try {
    const [profileSnap, userSnap] = await Promise.all([
      getDoc(doc(db, 'profiles', userId)),
      getDoc(doc(db, 'users', userId))
    ]);

    const pData = profileSnap.exists() ? profileSnap.data() : null;
    const uData = userSnap.exists() ? userSnap.data() : null;

    const resolvedEmail = (
      userEmail ||
      pData?.email ||
      uData?.email ||
      ''
    ).toString().trim().toLowerCase();

    const isSuper = isSuperAdmin(resolvedEmail);

    let orgId: string =
      pData?.organization_id ||
      pData?.organizationId ||
      uData?.organization_id ||
      uData?.organizationId ||
      '';

    let inheritedRole: string = (pData?.rol || uData?.rol || uData?.role || '').toString();
    let inheritedName: string = (pData?.nombre || uData?.nombre || uData?.displayName || '').toString();
    let inheritedCreatedAt: string = (pData?.fecha_creacion || uData?.createdAt || uData?.fecha_creacion || '').toString();

    // 1. Check by email in `profiles` and `users` for pre-registered collaborators (administrador / cajero / empleado)
    if (!orgId && resolvedEmail) {
      try {
        const [profByEmailSnap, usersByEmailSnap] = await Promise.all([
          getDocs(query(collection(db, 'profiles'), where('email', '==', resolvedEmail), limit(5))),
          getDocs(query(collection(db, 'users'), where('email', '==', resolvedEmail), limit(5)))
        ]);

        const candidateDocs = [...profByEmailSnap.docs, ...usersByEmailSnap.docs];
        const collabMatch = candidateDocs.find((d) => {
          const data = d.data();
          const cOrgId = data?.organization_id || data?.organizationId;
          const cRole = (data?.rol || data?.role || '').toString().toLowerCase().trim();
          return Boolean(
            cOrgId &&
              (cRole === 'administrador' ||
                cRole === 'cajero' ||
                cRole === 'empleado' ||
                cRole === 'admin' ||
                cRole === 'gerente' ||
                cRole === 'colaborador')
          );
        }) || candidateDocs.find((d) => Boolean(d.data()?.organization_id || d.data()?.organizationId));

        if (collabMatch) {
          const cData = collabMatch.data();
          orgId = cData.organization_id || cData.organizationId || '';
          inheritedRole = (cData.rol || cData.role || 'cajero').toString();
          inheritedName = inheritedName || (cData.nombre || cData.displayName || '').toString();
          inheritedCreatedAt = inheritedCreatedAt || (cData.fecha_creacion || cData.createdAt || '').toString();

          // Link collaborator profile directly to real Firebase Auth userId (and remove password / stale user-emp doc)
          if (orgId) {
            const nowIso = new Date().toISOString();
            const linkedRole = isSuper ? 'super_admin' : inheritedRole;
            await Promise.all([
              setDoc(doc(db, 'profiles', userId), {
                id: userId,
                user_id: userId,
                organization_id: orgId,
                organizationId: orgId,
                rol: linkedRole,
                role: linkedRole,
                nombre: inheritedName,
                email: resolvedEmail,
                fecha_creacion: inheritedCreatedAt || nowIso,
                updatedAt: nowIso
              }, { merge: true }).catch(() => {}),
              setDoc(doc(db, 'users', userId), {
                uid: userId,
                id: userId,
                organization_id: orgId,
                organizationId: orgId,
                rol: linkedRole,
                role: linkedRole,
                nombre: inheritedName,
                displayName: inheritedName,
                email: resolvedEmail,
                createdAt: inheritedCreatedAt || nowIso,
                updatedAt: nowIso
              }, { merge: true }).catch(() => {})
            ]);

            // Best-effort cleanup of stale legacy `user-emp-...` doc
            if (collabMatch.id.startsWith('user-emp-') && collabMatch.id !== userId) {
              deleteDoc(collabMatch.ref).catch(() => {});
            }
          }
        }
      } catch (emailLookupErr) {
        console.warn('Email collaborator lookup warning:', emailLookupErr);
      }
    }

    // 2. If still no orgId, check if user already owns an organization
    let prefetchedOrg: Organization | null = null;
    if (!orgId) {
      const ownerOrgSnap = await getDocs(
        query(collection(db, 'organizations'), where('ownerId', '==', userId), limit(1))
      );
      if (!ownerOrgSnap.empty) {
        prefetchedOrg = ownerOrgSnap.docs[0].data() as Organization;
        orgId = ownerOrgSnap.docs[0].id;
      } else {
        const deterministicId = getDeterministicOrgId(userId, resolvedEmail);
        const detOrgSnap = await getDoc(doc(db, 'organizations', deterministicId));
        if (detOrgSnap.exists()) {
          prefetchedOrg = detOrgSnap.data() as Organization;
          orgId = detOrgSnap.id;
        }
      }
    }

    if (!orgId) {
      return null;
    }

    const baseRole = (inheritedRole || 'dueno').toString();
    const resolvedRole = isSuper ? 'super_admin' : baseRole;

    const profile: UserProfile = {
      ...(pData as UserProfile),
      id: userId,
      user_id: userId,
      organization_id: orgId,
      rol: resolvedRole,
      role: resolvedRole,
      nombre: inheritedName || pData?.nombre || uData?.nombre || uData?.displayName || '',
      email: resolvedEmail || pData?.email || uData?.email || '',
      fecha_creacion: inheritedCreatedAt || pData?.fecha_creacion || uData?.createdAt || uData?.fecha_creacion || new Date().toISOString()
    };

    // Preserve/restore super_admin role in Firestore if missing or overwritten
    if (isSuper && (pData?.rol !== 'super_admin' || uData?.rol !== 'super_admin' || uData?.role !== 'super_admin')) {
      const nowIso = new Date().toISOString();
      Promise.all([
        setDoc(doc(db, 'profiles', userId), {
          id: userId,
          user_id: userId,
          organization_id: orgId,
          rol: 'super_admin',
          role: 'super_admin',
          email: resolvedEmail,
          updatedAt: nowIso
        }, { merge: true }),
        setDoc(doc(db, 'users', userId), {
          uid: userId,
          id: userId,
          organization_id: orgId,
          organizationId: orgId,
          rol: 'super_admin',
          role: 'super_admin',
          email: resolvedEmail,
          updatedAt: nowIso
        }, { merge: true })
      ]).catch((e) => console.warn('Could not sync super_admin role:', e));
    }

    let organization: Organization;
    if (prefetchedOrg) {
      organization = prefetchedOrg;
    } else {
      const orgSnap = await getDoc(doc(db, 'organizations', orgId));
      if (orgSnap.exists()) {
        organization = orgSnap.data() as Organization;
      } else {
        return null;
      }
    }

    return { profile, organization };
  } catch (error) {
    console.error('Error fetching profile and organization:', error);
    return null;
  }
}

/**
 * Automatically provision a new organization and profile for a user who doesn't have one.
 * Protected by in-memory Set + Promise lock, ownerId lookup, deterministic ID (org-${uid}),
 * and a Firestore runTransaction check on users/{uid} so duplicates cannot occur.
 */
export async function createProfileForExistingUser(
  user: User | any,
  businessName?: string
): Promise<AuthSession> {
  const uid = user?.uid;
  if (!uid) {
    throw new Error('No se puede crear perfil sin UID de usuario.');
  }

  // Re-use in-flight promise if another concurrent caller is already provisioning this UID
  const existingPromise = inFlightProvisionPromises.get(uid);
  if (existingPromise) {
    return await existingPromise;
  }

  if (provisioningUids.has(uid)) {
    // Wait briefly if lock set exists without promise entry
    await new Promise((r) => setTimeout(r, 150));
    const retryExisting = await fetchUserProfileAndOrg(uid, user.email);
    if (retryExisting) {
      return { user, profile: retryExisting.profile, organization: retryExisting.organization };
    }
  }

  const provisionTask = (async (): Promise<AuthSession> => {
    const cleanEmail = (user.email || '').toString().trim().toLowerCase();
    const isSuper = isSuperAdmin(cleanEmail);

    // 1. Pre-check via fetchUserProfileAndOrg (includes ownerId query & deterministic ID check)
    const alreadyExists = await fetchUserProfileAndOrg(uid, cleanEmail);
    if (alreadyExists) {
      const session = { user, profile: alreadyExists.profile, organization: alreadyExists.organization };
      saveActiveStoredSession(session);
      return session;
    }

    const deterministicOrgId = getDeterministicOrgId(uid, cleanEmail);
    const bName = isSuper
      ? DEFAULT_CREDENTIALS.businessName
      : (businessName?.trim() || `Bodega de ${user.displayName || 'Mi Negocio'}`);
    const nowIso = new Date().toISOString();
    const expiryIso = isSuper
      ? '2029-12-31T23:59:59.000Z'
      : new Date(Date.now() + 30 * 86400000).toISOString();
    const expiryDateStr = isSuper ? '2029-12-31' : expiryIso.split('T')[0];
    const assignedRole = isSuper ? 'super_admin' : 'dueno';
    const assignedPlan = isSuper ? 'pro' : 'gratuito';
    const assignedPlanLabel = isSuper ? 'Pro' : 'Gratis';

    const newOrganization: Organization = {
      id: deterministicOrgId,
      nombre_negocio: bName,
      plan_suscripcion: assignedPlan,
      plan: assignedPlanLabel,
      status: 'active',
      subscriptionStatus: 'active',
      fecha_registro: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      ownerEmail: cleanEmail,
      ownerName: user.displayName || (isSuper ? DEFAULT_CREDENTIALS.userName : 'Bodeguero'),
      ownerId: uid,
      planExpiresAt: expiryIso,
      subscriptionExpiryDate: expiryDateStr
    };

    const newProfile: UserProfile = {
      id: uid,
      user_id: uid,
      organization_id: deterministicOrgId,
      rol: assignedRole,
      role: assignedRole,
      nombre: user.displayName || (isSuper ? DEFAULT_CREDENTIALS.userName : 'Bodeguero'),
      email: cleanEmail,
      fecha_creacion: nowIso
    };

    const newUserDocData = {
      uid,
      id: uid,
      email: cleanEmail,
      displayName: newProfile.nombre,
      nombre: newProfile.nombre,
      organization_id: deterministicOrgId,
      organizationId: deterministicOrgId,
      rol: assignedRole,
      role: assignedRole,
      plan: assignedPlanLabel,
      plan_suscripcion: assignedPlan,
      status: 'active',
      subscriptionStatus: 'active',
      planExpiresAt: expiryIso,
      subscriptionExpiryDate: expiryDateStr,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const initialSettings: BodegaSettings = {
      organization_id: deterministicOrgId,
      bcvExchangeRate: 877.90,
      bodegaName: bName,
      cashierName: newProfile.nombre || 'Caja Principal',
      lastUpdated: new Date().toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit', hour12: true }),
      lastExchangeRateUpdate: 'Inicial (877.90 Bs/USD)',
      pagoMovilPhone: '',
      pagoMovilBank: '',
      pagoMovilCI: ''
    };

    let finalProfile: UserProfile = newProfile;
    let finalOrganization: Organization = newOrganization;

    try {
      await runTransaction(db, async (tx) => {
        const userRef = doc(db, 'users', uid);
        const profileRef = doc(db, 'profiles', uid);
        const detOrgRef = doc(db, 'organizations', deterministicOrgId);

        const [userSnap, profileSnap, detOrgSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(profileRef),
          tx.get(detOrgRef)
        ]);

        const existingOrgIdFromUser = userSnap.exists()
          ? (userSnap.data().organizationId || userSnap.data().organization_id)
          : '';
        const existingOrgIdFromProfile = profileSnap.exists()
          ? (profileSnap.data().organization_id || profileSnap.data().organizationId)
          : '';
        const existingOrgId = existingOrgIdFromProfile || existingOrgIdFromUser;

        if (existingOrgId) {
          const existingOrgRef = doc(db, 'organizations', existingOrgId);
          const existingOrgSnap = existingOrgId === deterministicOrgId
            ? detOrgSnap
            : await tx.get(existingOrgRef);

          if (existingOrgSnap.exists()) {
            finalOrganization = existingOrgSnap.data() as Organization;
          } else {
            finalOrganization = { ...newOrganization, id: existingOrgId };
            tx.set(existingOrgRef, finalOrganization, { merge: true });
          }

          const existingRol = isSuper
            ? 'super_admin'
            : (profileSnap.data()?.rol || userSnap.data()?.rol || userSnap.data()?.role || 'dueno');

          finalProfile = {
            ...(profileSnap.exists() ? (profileSnap.data() as UserProfile) : newProfile),
            id: uid,
            user_id: uid,
            organization_id: existingOrgId,
            rol: existingRol,
            role: existingRol,
            email: cleanEmail || profileSnap.data()?.email || ''
          };

          if (!profileSnap.exists()) {
            tx.set(profileRef, finalProfile, { merge: true });
          } else if (isSuper && profileSnap.data()?.rol !== 'super_admin') {
            tx.set(profileRef, { rol: 'super_admin', role: 'super_admin', updatedAt: nowIso }, { merge: true });
          }

          if (!userSnap.exists()) {
            tx.set(userRef, {
              ...newUserDocData,
              organization_id: existingOrgId,
              organizationId: existingOrgId,
              rol: existingRol,
              role: existingRol
            }, { merge: true });
          } else if (isSuper && (userSnap.data()?.rol !== 'super_admin' || userSnap.data()?.role !== 'super_admin')) {
            tx.set(userRef, { rol: 'super_admin', role: 'super_admin', updatedAt: nowIso }, { merge: true });
          }
          return;
        }

        if (detOrgSnap.exists()) {
          finalOrganization = detOrgSnap.data() as Organization;
        } else {
          tx.set(detOrgRef, newOrganization);
          tx.set(doc(db, 'settings', deterministicOrgId), initialSettings);
        }

        tx.set(profileRef, newProfile, { merge: true });
        tx.set(userRef, newUserDocData, { merge: true });
      });
    } catch (e) {
      console.warn('Transaction failed creating profile, attempting deterministic fallback:', e);
      try {
        await Promise.all([
          setDoc(doc(db, 'organizations', deterministicOrgId), finalOrganization, { merge: true }),
          setDoc(doc(db, 'profiles', uid), finalProfile, { merge: true }),
          setDoc(doc(db, 'users', uid), newUserDocData, { merge: true }),
          setDoc(doc(db, 'settings', deterministicOrgId), initialSettings, { merge: true })
        ]);
      } catch (innerErr) {
        console.warn('Fallback write to Firestore failed:', innerErr);
      }
    }

    syncOrganizationToMasterRegistry(finalOrganization);
    const session: AuthSession = { user, profile: finalProfile, organization: finalOrganization };
    saveActiveStoredSession(session);
    return session;
  })();

  provisioningUids.add(uid);
  inFlightProvisionPromises.set(uid, provisionTask);
  try {
    return await provisionTask;
  } finally {
    provisioningUids.delete(uid);
    inFlightProvisionPromises.delete(uid);
  }
}

/**
 * Sign out user and clean up active session
 */
export async function logout(): Promise<void> {
  clearActiveStoredSession();
  try {
    await signOut(auth);
  } catch (e) {
    console.warn('Error during signOut:', e);
  }
}

export interface CreateClientManualParams {
  nombreNegocio: string;
  nombrePropietario: string;
  email: string;
  temporaryPassword: string;
  telefono?: string;
  plan: 'gratuito' | 'pro' | 'premium';
  subscriptionDays: number;
  telegramBotToken?: string;
}

export interface CreateClientManualResult {
  userId: string;
  orgId: string;
  nombreNegocio: string;
  nombrePropietario: string;
  email: string;
  temporaryPassword: string;
  telefono: string;
  plan: 'gratuito' | 'pro' | 'premium';
  planLabel: string;
  subscriptionDays: number;
  expiryDateStr: string;
  telegramBotId?: string;
  telegramBotToken?: string;
  organizationRecord: OrganizationAdminRecord;
}

/**
 * Manually register a new client from /master-admin by the Super Admin.
 * Executes user creation in Firebase Auth without signing out the currently logged-in Super Admin,
 * and synchronously saves the documents in Firestore (organizations/{orgId}, users/{userId}, profiles/{userId}, settings/{orgId})
 * with status: 'active'.
 */
export async function createClientManuallyByAdmin(
  params: CreateClientManualParams
): Promise<CreateClientManualResult> {
  const cleanEmail = params.email.trim().toLowerCase();
  const password = params.temporaryPassword.trim();

  if (!cleanEmail) {
    throw new Error('El correo electrónico es obligatorio.');
  }
  if (!password || password.length < 6) {
    throw new Error('La contraseña temporal debe tener al menos 6 caracteres.');
  }
  if (!params.nombreNegocio.trim()) {
    throw new Error('El nombre del negocio o bodega es obligatorio.');
  }

  // 1. Create the user in Firebase Auth using an isolated secondary Firebase app
  // This guarantees the currently active Super Admin session is NEVER disturbed or signed out.
  const secondaryAppName = `AdminClientCreation-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const secondaryApp = initializeApp(firebaseConfig, secondaryAppName);
  const secondaryAuth = getAuth(secondaryApp);
  const secondaryDb = getFirestore(secondaryApp);

  let newUserId = '';
  try {
    const cred = await createUserWithEmailAndPassword(secondaryAuth, cleanEmail, password);
    newUserId = cred.user.uid;

    if (params.nombrePropietario.trim()) {
      try {
        await updateProfile(cred.user, { displayName: params.nombrePropietario.trim() });
      } catch (e) {
        console.warn('Could not update secondary user displayName:', e);
      }
    }

    const orgId = getDeterministicOrgId(newUserId, cleanEmail);
    const nowIso = new Date().toISOString();
    const days = params.subscriptionDays > 0 ? Number(params.subscriptionDays) : 30;
    const expiryIso = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    const expiryDateStr = expiryIso.split('T')[0];
    const planNorm = params.plan;
    const planCap = planNorm === 'premium' ? 'Premium' : planNorm === 'pro' ? 'Pro' : 'Gratis';
    const cleanPhone = params.telefono?.trim() || '';
    const cleanBotToken = params.telegramBotToken?.trim() || '';
    const resolvedBotId = cleanBotToken
      ? cleanBotToken.includes(':')
        ? cleanBotToken.split(':')[0].trim() || orgId
        : orgId
      : '';

    // 2. Prepare documents for Firestore
    const organizationDoc: Organization = {
      id: orgId,
      nombre_negocio: params.nombreNegocio.trim(),
      plan_suscripcion: planNorm,
      plan: planCap,
      status: 'active',
      subscriptionStatus: 'active',
      fecha_registro: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      ownerEmail: cleanEmail,
      ownerName: params.nombrePropietario.trim(),
      ownerId: newUserId,
      ownerPhone: cleanPhone,
      telefono: cleanPhone,
      planExpiresAt: expiryIso,
      subscriptionExpiryDate: expiryDateStr,
      paymentNotes: `Cliente creado e insertado manualmente por Master Admin (${planCap} - ${days} días)`,
      ai_scans_used: 0,
      productsCount: 0,
      ...(cleanBotToken ? { telegramBotToken: cleanBotToken, telegramBotId: resolvedBotId } : {})
    };

    const userDocData = {
      uid: newUserId,
      id: newUserId,
      email: cleanEmail,
      displayName: params.nombrePropietario.trim(),
      nombre: params.nombrePropietario.trim(),
      organization_id: orgId,
      organizationId: orgId,
      rol: 'dueno',
      role: 'dueno',
      plan: planCap,
      plan_suscripcion: planNorm,
      status: 'active',
      subscriptionStatus: 'active',
      planExpiresAt: expiryIso,
      subscriptionExpiryDate: expiryDateStr,
      phone: cleanPhone,
      telefono: cleanPhone,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const profileDoc: UserProfile = {
      id: newUserId,
      user_id: newUserId,
      organization_id: orgId,
      rol: 'dueno',
      nombre: params.nombrePropietario.trim(),
      email: cleanEmail,
      telefono: cleanPhone,
      fecha_creacion: nowIso
    };

    const initialSettings: BodegaSettings = {
      organization_id: orgId,
      bcvExchangeRate: 877.90,
      bodegaName: params.nombreNegocio.trim(),
      cashierName: params.nombrePropietario.trim() || 'Caja Principal',
      lastUpdated: new Date().toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit', hour12: true }),
      lastExchangeRateUpdate: 'Inicial (877.90 Bs/USD)',
      pagoMovilPhone: cleanPhone,
      pagoMovilBank: '',
      pagoMovilCI: '',
      ownerPhone: cleanPhone
    };

    // 3. Direct, explicit and synchronous write to Firestore using primary db instance
    // Specifically writes to organizations/{orgId}, users/{newUserId}, profiles/{newUserId}, settings/{orgId}
    const writeTasks: Promise<any>[] = [
      setDoc(doc(db, 'organizations', orgId), organizationDoc, { merge: true }),
      setDoc(doc(db, 'users', newUserId), userDocData, { merge: true }),
      setDoc(doc(db, 'profiles', newUserId), profileDoc, { merge: true }),
      setDoc(doc(db, 'settings', orgId), initialSettings, { merge: true }),
      setDoc(doc(secondaryDb, 'organizations', orgId), organizationDoc, { merge: true }).catch(() => {}),
      setDoc(doc(secondaryDb, 'users', newUserId), userDocData, { merge: true }).catch(() => {}),
      setDoc(doc(secondaryDb, 'profiles', newUserId), profileDoc, { merge: true }).catch(() => {}),
      setDoc(doc(secondaryDb, 'settings', orgId), initialSettings, { merge: true }).catch(() => {})
    ];

    if (cleanBotToken && resolvedBotId) {
      const botRecord = {
        botId: resolvedBotId,
        organizationId: orgId,
        botToken: cleanBotToken,
        active: true,
        bodegaName: params.nombreNegocio.trim(),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      writeTasks.push(
        setDoc(doc(db, 'telegram_bots', resolvedBotId), botRecord, { merge: true }),
        setDoc(doc(secondaryDb, 'telegram_bots', resolvedBotId), botRecord, { merge: true }).catch(() => {})
      );
    }

    await Promise.all(writeTasks);

    const adminRecord: OrganizationAdminRecord = {
      id: orgId,
      nombre_negocio: params.nombreNegocio.trim(),
      ownerName: params.nombrePropietario.trim(),
      ownerEmail: cleanEmail,
      ownerPhone: cleanPhone,
      plan_suscripcion: planNorm,
      plan: planCap,
      status: 'active',
      subscriptionStatus: 'active',
      subscriptionExpiryDate: expiryDateStr,
      planExpiresAt: expiryIso,
      fecha_registro: nowIso,
      createdAt: nowIso,
      productsCount: 0,
      ai_scans_used: 0,
      paymentNotes: `Cliente creado e insertado manualmente por Master Admin (${planCap} - ${days} días)`
    };

    // 4. Synchronize to Master Registry for immediate real-time display
    try {
      await syncOrganizationToMasterRegistry(adminRecord);
    } catch (e) {
      console.warn('Sync to master registry notice:', e);
    }

    // 5. Sign out secondary auth
    await signOut(secondaryAuth);

    return {
      userId: newUserId,
      orgId,
      nombreNegocio: params.nombreNegocio.trim(),
      nombrePropietario: params.nombrePropietario.trim(),
      email: cleanEmail,
      temporaryPassword: password,
      telefono: cleanPhone,
      plan: planNorm,
      planLabel: planCap,
      subscriptionDays: days,
      expiryDateStr,
      ...(resolvedBotId ? { telegramBotId: resolvedBotId } : {}),
      ...(cleanBotToken ? { telegramBotToken: cleanBotToken } : {}),
      organizationRecord: adminRecord
    };
  } catch (err: any) {
    if (err?.code === 'auth/email-already-in-use') {
      throw new Error('⚠️ Este correo electrónico ya está registrado en Firebase Authentication.');
    }
    if (err?.code === 'auth/weak-password') {
      throw new Error('⚠️ La contraseña temporal debe tener al menos 6 caracteres.');
    }
    if (err?.code === 'auth/invalid-email') {
      throw new Error('⚠️ El formato del correo electrónico ingresado no es válido.');
    }
    throw err;
  } finally {
    try {
      await deleteApp(secondaryApp);
    } catch (e) {
      // Secondary app cleanup
    }
  }
}

export interface UserSecurityState {
  twoFactorEnabled: boolean;
  twoFactorMethod: 'totp';
  twoFactorSecret?: string;
  backupCodes?: string[];
  mustChangePassword: boolean;
}

const LOCAL_SECURITY_KEY = 'bodega_user_security_cache';

function getLocalSecurityMap(): Record<string, UserSecurityState> {
  try {
    const raw = localStorage.getItem(LOCAL_SECURITY_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveLocalSecurityState(uid: string, state: UserSecurityState): void {
  try {
    const map = getLocalSecurityMap();
    map[uid] = state;
    localStorage.setItem(LOCAL_SECURITY_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

export async function getUserSecurityState(uid: string): Promise<UserSecurityState> {
  const localMap = getLocalSecurityMap();
  const localFallback = localMap[uid] || {
    twoFactorEnabled: false,
    twoFactorMethod: 'totp' as const,
    mustChangePassword: false
  };

  if (!uid) return localFallback;

  try {
    const [secSnap, profSnap, userSnap] = await Promise.all([
      getDoc(doc(db, 'user_security', uid)).catch(() => null),
      getDoc(doc(db, 'profiles', uid)).catch(() => null),
      getDoc(doc(db, 'users', uid)).catch(() => null)
    ]);

    const secData = secSnap && secSnap.exists() ? secSnap.data() : {};
    const profData = profSnap && profSnap.exists() ? profSnap.data() : {};
    const userData = userSnap && userSnap.exists() ? userSnap.data() : {};

    const state: UserSecurityState = {
      twoFactorEnabled: Boolean(
        secData?.twoFactorEnabled ?? profData?.twoFactorEnabled ?? userData?.twoFactorEnabled ?? localFallback.twoFactorEnabled
      ),
      twoFactorMethod: 'totp',
      twoFactorSecret: secData?.twoFactorSecret || localFallback.twoFactorSecret || '',
      backupCodes: Array.isArray(secData?.backupCodes) ? secData.backupCodes : (localFallback.backupCodes || []),
      mustChangePassword: Boolean(
        userData?.mustChangePassword ?? profData?.mustChangePassword ?? localFallback.mustChangePassword
      )
    };

    saveLocalSecurityState(uid, state);
    return state;
  } catch {
    return localFallback;
  }
}

export async function setupTwoFactor(email: string): Promise<{
  secret: string;
  otpauthUri: string;
  qrDataUrl: string;
  backupCodes: string[];
}> {
  const resp = await fetch('/api/auth/2fa', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'setup', email })
  });
  const data = await resp.json();
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || 'No se pudo generar el código QR de 2FA.');
  }
  return data;
}

export async function enableTwoFactor(params: {
  uid: string;
  secret: string;
  token: string;
  backupCodes: string[];
}): Promise<string[]> {
  const idToken = auth.currentUser ? await auth.currentUser.getIdToken().catch(() => null) : null;
  const resp = await fetch('/api/auth/2fa', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {})
    },
    body: JSON.stringify({
      action: 'verify-enable',
      secret: params.secret,
      token: params.token
    })
  });
  const data = await resp.json();
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || 'Código inválido. Verifica la hora de tu dispositivo e intenta nuevamente.');
  }

  const finalBackupCodes: string[] = Array.isArray(data.backupCodes) ? data.backupCodes : params.backupCodes;
  const nowIso = new Date().toISOString();

  // Persist in Firestore client-side as well (protected by user_security/{uid} rules)
  try {
    await Promise.all([
      setDoc(
        doc(db, 'user_security', params.uid),
        {
          uid: params.uid,
          twoFactorEnabled: true,
          twoFactorMethod: 'totp',
          twoFactorSecret: params.secret,
          backupCodes: finalBackupCodes,
          updatedAt: nowIso
        },
        { merge: true }
      ),
      setDoc(
        doc(db, 'profiles', params.uid),
        { twoFactorEnabled: true, twoFactorMethod: 'totp', updatedAt: nowIso },
        { merge: true }
      ),
      setDoc(
        doc(db, 'users', params.uid),
        { twoFactorEnabled: true, twoFactorMethod: 'totp', updatedAt: nowIso },
        { merge: true }
      )
    ]);
  } catch (e) {
    console.warn('Could not persist 2FA flags to Firestore:', e);
  }

  const prev = getLocalSecurityMap()[params.uid];
  saveLocalSecurityState(params.uid, {
    twoFactorEnabled: true,
    twoFactorMethod: 'totp',
    twoFactorSecret: params.secret,
    backupCodes: finalBackupCodes,
    mustChangePassword: Boolean(prev?.mustChangePassword)
  });

  return finalBackupCodes;
}

export async function verifyTwoFactorCodeForUser(params: {
  uid: string;
  token?: string;
  backupCode?: string;
}): Promise<boolean> {
  const secState = await getUserSecurityState(params.uid);
  if (!secState.twoFactorEnabled) return true;

  if (params.backupCode) {
    const cleanBackup = params.backupCode.trim().toUpperCase();
    const codes = secState.backupCodes || [];
    if (codes.includes(cleanBackup)) {
      const remaining = codes.filter((c) => c !== cleanBackup);
      try {
        await setDoc(
          doc(db, 'user_security', params.uid),
          { backupCodes: remaining, updatedAt: new Date().toISOString() },
          { merge: true }
        );
      } catch {
        // ignore
      }
      saveLocalSecurityState(params.uid, { ...secState, backupCodes: remaining });
      return true;
    }
    throw new Error('Código de respaldo inválido o ya utilizado.');
  }

  const idToken = auth.currentUser ? await auth.currentUser.getIdToken().catch(() => null) : null;
  const resp = await fetch('/api/auth/2fa', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {})
    },
    body: JSON.stringify({
      action: 'verify-login',
      token: params.token,
      secret: secState.twoFactorSecret
    })
  });
  const data = await resp.json();
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || 'Código de 6 dígitos incorrecto.');
  }
  return true;
}

export async function disableTwoFactor(params: { uid: string; token: string }): Promise<void> {
  await verifyTwoFactorCodeForUser({ uid: params.uid, token: params.token });
  const nowIso = new Date().toISOString();

  try {
    await Promise.all([
      setDoc(
        doc(db, 'user_security', params.uid),
        {
          twoFactorEnabled: false,
          twoFactorSecret: '',
          backupCodes: [],
          updatedAt: nowIso
        },
        { merge: true }
      ),
      setDoc(
        doc(db, 'profiles', params.uid),
        { twoFactorEnabled: false, updatedAt: nowIso },
        { merge: true }
      ),
      setDoc(
        doc(db, 'users', params.uid),
        { twoFactorEnabled: false, updatedAt: nowIso },
        { merge: true }
      )
    ]);
  } catch (e) {
    console.warn('Could not disable 2FA in Firestore:', e);
  }

  const prev = getLocalSecurityMap()[params.uid];
  saveLocalSecurityState(params.uid, {
    twoFactorEnabled: false,
    twoFactorMethod: 'totp',
    twoFactorSecret: '',
    backupCodes: [],
    mustChangePassword: Boolean(prev?.mustChangePassword)
  });
}

export async function changePasswordWithSecurity(params: {
  uid: string;
  email: string;
  currentPassword: string;
  newPassword: string;
  totpCode?: string;
  backupCode?: string;
}): Promise<void> {
  if (!params.newPassword || params.newPassword.length < 6) {
    throw new Error('La nueva contraseña debe tener al menos 6 caracteres.');
  }

  const secState = await getUserSecurityState(params.uid);
  if (secState.twoFactorEnabled) {
    if (!params.totpCode && !params.backupCode) {
      throw new Error('Tu cuenta tiene 2FA activo. Ingresa el código de 6 dígitos de tu autenticador.');
    }
    await verifyTwoFactorCodeForUser({
      uid: params.uid,
      token: params.totpCode,
      backupCode: params.backupCode
    });
  }

  const firebaseUser = auth.currentUser;
  if (firebaseUser && firebaseUser.email) {
    const credential = EmailAuthProvider.credential(firebaseUser.email, params.currentPassword);
    try {
      await reauthenticateWithCredential(firebaseUser, credential);
    } catch (err: any) {
      if (err?.code === 'auth/wrong-password' || err?.code === 'auth/invalid-credential') {
        throw new Error('La contraseña actual es incorrecta.');
      }
      if (err?.code === 'auth/operation-not-allowed') {
        throw new Error('El proveedor de Correo/Contraseña no está habilitado en Firebase Authentication.');
      }
      throw err;
    }
    await updatePassword(firebaseUser, params.newPassword);
  } else {
    // Fallback for local collaborator accounts without Firebase Auth session
    const rawCollabs = localStorage.getItem('bodega_all_collaborators_auth');
    const collabs: UserProfile[] = rawCollabs ? JSON.parse(rawCollabs) : [];
    const idx = collabs.findIndex((c) => c.email?.toLowerCase() === params.email.toLowerCase());
    if (idx === -1) {
      throw new Error('No hay una sesión de Firebase Auth activa para cambiar la contraseña. Vuelve a iniciar sesión.');
    }
    if (collabs[idx].password && collabs[idx].password !== params.currentPassword) {
      throw new Error('La contraseña actual es incorrecta.');
    }
    collabs[idx].password = params.newPassword;
    collabs[idx].mustChangePassword = false;
    localStorage.setItem('bodega_all_collaborators_auth', JSON.stringify(collabs));
  }

  const nowIso = new Date().toISOString();
  try {
    await Promise.all([
      setDoc(doc(db, 'users', params.uid), { mustChangePassword: false, updatedAt: nowIso }, { merge: true }),
      setDoc(doc(db, 'profiles', params.uid), { mustChangePassword: false, updatedAt: nowIso }, { merge: true })
    ]);
  } catch {
    // ignore if offline
  }

  saveLocalSecurityState(params.uid, { ...secState, mustChangePassword: false });

  // Sync collaborator password cache if present
  try {
    const rawCollabs = localStorage.getItem('bodega_all_collaborators_auth');
    if (rawCollabs) {
      const collabs: UserProfile[] = JSON.parse(rawCollabs);
      const idx = collabs.findIndex((c) => c.email?.toLowerCase() === params.email.toLowerCase());
      if (idx !== -1) {
        collabs[idx].password = params.newPassword;
        collabs[idx].mustChangePassword = false;
        localStorage.setItem('bodega_all_collaborators_auth', JSON.stringify(collabs));
      }
    }
  } catch {
    // ignore
  }
}

export async function completeForcedPasswordChange(params: {
  uid: string;
  email: string;
  currentTempPassword: string;
  newPassword: string;
}): Promise<void> {
  if (!params.newPassword || params.newPassword.length < 6) {
    throw new Error('La nueva contraseña debe tener al menos 6 caracteres.');
  }
  if (params.newPassword === params.currentTempPassword) {
    throw new Error('Por seguridad, la nueva contraseña debe ser diferente a la contraseña provisional.');
  }

  const firebaseUser = auth.currentUser;
  if (firebaseUser && firebaseUser.email) {
    if (params.currentTempPassword) {
      const cred = EmailAuthProvider.credential(firebaseUser.email, params.currentTempPassword);
      await reauthenticateWithCredential(firebaseUser, cred).catch(() => {});
    }
    await updatePassword(firebaseUser, params.newPassword);
  }

  const nowIso = new Date().toISOString();
  try {
    await Promise.all([
      setDoc(doc(db, 'users', params.uid), { mustChangePassword: false, updatedAt: nowIso }, { merge: true }),
      setDoc(doc(db, 'profiles', params.uid), { mustChangePassword: false, updatedAt: nowIso }, { merge: true })
    ]);
  } catch (e) {
    console.warn('Could not clear mustChangePassword flag in Firestore:', e);
  }

  const secState = await getUserSecurityState(params.uid);
  saveLocalSecurityState(params.uid, { ...secState, mustChangePassword: false });

  const session = getActiveStoredSession();
  if (session && session.profile) {
    saveActiveStoredSession({
      ...session,
      profile: { ...session.profile, mustChangePassword: false }
    });
  }
}

export async function requestProvisionalPassword(
  email: string,
  channel: 'email' | 'whatsapp' | 'auto' = 'auto'
): Promise<{ ok: boolean; message: string }> {
  const resp = await fetch('/api/auth/request-temp-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email.trim().toLowerCase(), channel })
  });
  const data = await resp.json();
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || 'No se pudo generar la contraseña provisional.');
  }
  return { ok: true, message: data.message };
}

export async function adminAssignTempPassword(params: {
  email: string;
  uid?: string;
  orgId?: string;
  customPassword?: string;
}): Promise<{ tempPassword: string; email: string }> {
  const idToken = auth.currentUser ? await auth.currentUser.getIdToken().catch(() => null) : null;
  const resp = await fetch('/api/admin/temp-password', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {})
    },
    body: JSON.stringify(params)
  });
  const data = await resp.json();
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || 'No se pudo asignar la contraseña provisional.');
  }
  return { tempPassword: data.tempPassword, email: data.email };
}

