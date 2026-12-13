import React, { useState, useEffect } from 'react';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase/config';
import {
  registerBusiness,
  loginWithEmail,
  loginWithGoogleMultiTenant,
  saveActiveStoredSession,
  resetPassword,
  getUserSecurityState,
  verifyTwoFactorCodeForUser,
  requestProvisionalPassword,
  logout as authLogout,
  AuthSession
} from '../firebase/authService';
import { subscribeToOrganization } from '../firebase/firestoreService';
import { DirectPaymentModal } from './DirectPaymentModal';

interface AuthViewProps {
  initialMode?: 'login' | 'register';
  onAuthSuccess: (session: AuthSession, enteredPassword?: string) => void;
  onNavigate: (path: string) => void;
  onShowToast: (msg: string, icon?: string) => void;
  bcvRate?: number;
}

export const AuthView: React.FC<AuthViewProps> = ({
  initialMode = 'login',
  onAuthSuccess,
  onNavigate,
  onShowToast,
  bcvRate = 877.90
}) => {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Password Recovery State
  const [isResetPasswordOpen, setIsResetPasswordOpen] = useState(false);
  const [resetMethod, setResetMethod] = useState<'email_link' | 'provisional'>('email_link');
  const [resetEmail, setResetEmail] = useState('');
  const [resetLoading, setResetLoading] = useState(false);
  const [resetSuccessMessage, setResetSuccessMessage] = useState<string | null>(null);
  const [resetErrorMessage, setResetErrorMessage] = useState<string | null>(null);

  // 2FA Verification Challenge State
  const [pending2FASession, setPending2FASession] = useState<AuthSession | null>(null);
  const [pending2FAPassword, setPending2FAPassword] = useState<string>('');
  const [twoFactorToken, setTwoFactorToken] = useState('');
  const [useBackupCode, setUseBackupCode] = useState(false);
  const [twoFactorBackupCode, setTwoFactorBackupCode] = useState('');
  const [twoFactorError, setTwoFactorError] = useState<string | null>(null);
  const [verifying2FA, setVerifying2FA] = useState(false);

  // Form Fields - Initialized completely empty ("") for all users
  const [nombreNegocio, setNombreNegocio] = useState('');
  const [nombreUsuario, setNombreUsuario] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [planSuscripcion, setPlanSuscripcion] = useState<'gratuito' | 'pro' | 'premium'>('pro');

  // Mandatory Payment Modal State for Paid Plans
  const [isDirectPaymentOpen, setIsDirectPaymentOpen] = useState(false);
  const [registeredPaidOrg, setRegisteredPaidOrg] = useState<{
    nombreNegocio: string;
    email: string;
    plan: 'pro' | 'premium';
    orgId?: string;
    session?: AuthSession;
    password?: string;
  } | null>(null);

  // Real-time listener: automatically unlock when Super Admin activates the plan
  useEffect(() => {
    if (!registeredPaidOrg?.orgId) return;

    const orgId = registeredPaidOrg.orgId;
    let isHandled = false;

    const handleActivation = async (updatedOrg: any) => {
      if (isHandled) return;
      isHandled = true;

      const activatedPlan = (updatedOrg.plan || updatedOrg.plan_suscripcion || registeredPaidOrg.plan).toUpperCase();
      onShowToast(`🎉 ¡Plan ${activatedPlan} activado con éxito! Ingresando a tu negocio...`, 'celebration');
      setIsDirectPaymentOpen(false);

      if (registeredPaidOrg.password) {
        try {
          const freshSession = await loginWithEmail(registeredPaidOrg.email, registeredPaidOrg.password);
          saveActiveStoredSession(freshSession);
          setRegisteredPaidOrg(null);
          onAuthSuccess(freshSession);
          return;
        } catch (e) {
          console.warn('Auto-login with password failed, using base session:', e);
        }
      }

      const baseSession = registeredPaidOrg.session;
      if (baseSession) {
        const updatedSession: AuthSession = {
          ...baseSession,
          organization: updatedOrg
        };
        saveActiveStoredSession(updatedSession);
        setRegisteredPaidOrg(null);
        onAuthSuccess(updatedSession);
      }
    };

    // Periodic check in addition to onSnapshot
    const checkStatus = async () => {
      try {
        const snap = await getDoc(doc(db, 'organizations', orgId));
        if (snap.exists()) {
          const data = snap.data();
          const isNowActive = (data.subscriptionStatus === 'active' || data.status === 'active');
          if (isNowActive) {
            await handleActivation(data);
          }
        }
      } catch (e) {
        // Ignore periodic check error
      }
    };

    const interval = setInterval(checkStatus, 3500);

    const unsub = subscribeToOrganization(orgId, (updatedOrg) => {
      const isNowActive = (updatedOrg.subscriptionStatus || updatedOrg.status) === 'active';
      if (isNowActive) {
        handleActivation(updatedOrg);
      }
    });

    return () => {
      clearInterval(interval);
      unsub();
    };
  }, [registeredPaidOrg?.orgId, registeredPaidOrg?.session, registeredPaidOrg?.plan, registeredPaidOrg?.password, registeredPaidOrg?.email, onAuthSuccess, onShowToast]);

  const switchMode = (newMode: 'login' | 'register') => {
    setErrorMessage(null);
    setRegisteredPaidOrg(null);
    setMode(newMode);
    onNavigate(newMode === 'register' ? '/register' : '/login');
  };

  const mapAuthError = (err: any): string => {
    const code = err?.code || '';
    if (code === 'auth/email-already-in-use') {
      return '⚠️ Este correo ya se encuentra registrado. Por favor inicia sesión o recupera tu contraseña.';
    }
    if (code === 'auth/operation-not-allowed') {
      return '⚠️ El método de Correo/Contraseña no está habilitado en Firebase Authentication (auth/operation-not-allowed). Habilítalo en Firebase Console.';
    }
    if (
      code === 'auth/invalid-credential' ||
      code === 'auth/wrong-password' ||
      code === 'auth/user-not-found'
    ) {
      return 'Correo o contraseña incorrectos. Verifica tus datos o recupera tu contraseña.';
    }
    if (code === 'auth/weak-password') {
      return 'La contraseña debe contener al menos 6 caracteres.';
    }
    if (code === 'auth/invalid-email') {
      return 'El formato del correo electrónico no es válido.';
    }
    if (code === 'auth/popup-closed-by-user') {
      return 'La ventana de Google fue cerrada antes de completar el acceso.';
    }
    return err?.message || 'Ocurrió un error al procesar la solicitud.';
  };

  const handleSendPasswordReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setResetErrorMessage(null);
    setResetSuccessMessage(null);

    const clean = resetEmail.trim().toLowerCase();
    if (!clean) {
      setResetErrorMessage('Por favor ingresa tu correo electrónico.');
      return;
    }

    setResetLoading(true);
    try {
      if (resetMethod === 'provisional') {
        const res = await requestProvisionalPassword(clean, 'auto');
        setResetSuccessMessage(res.message);
        onShowToast(res.message, 'lock_reset');
      } else {
        await resetPassword(clean);
        setResetSuccessMessage('📩 Te hemos enviado un enlace a tu correo para restablecer tu contraseña.');
        onShowToast('📩 Te hemos enviado un enlace a tu correo para restablecer tu contraseña.', 'mark_email_read');
      }
    } catch (err: any) {
      setResetErrorMessage(err?.message || 'No se pudo procesar la recuperación.');
    } finally {
      setResetLoading(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);

    if (!nombreNegocio.trim()) {
      setErrorMessage('Por favor ingresa el nombre de tu negocio o bodega.');
      return;
    }
    if (!nombreUsuario.trim()) {
      setErrorMessage('Por favor ingresa tu nombre completo.');
      return;
    }
    if (!email.trim()) {
      setErrorMessage('Por favor ingresa un correo electrónico válido.');
      return;
    }
    if (password.length < 6) {
      setErrorMessage('La contraseña debe tener al menos 6 caracteres.');
      return;
    }
    if (password !== confirmPassword) {
      setErrorMessage('Las contraseñas no coinciden.');
      return;
    }

    setLoading(true);
    try {
      const session = await registerBusiness({
        nombreNegocio,
        nombreUsuario,
        email,
        password,
        planSuscripcion
      });

      if (planSuscripcion === 'pro' || planSuscripcion === 'premium') {
        // Enforce mandatory payment: DO NOT redirect to dashboard!
        setRegisteredPaidOrg({
          nombreNegocio: session.organization.nombre_negocio,
          email: session.organization.ownerEmail || email.trim(),
          plan: planSuscripcion,
          orgId: session.organization.id,
          session,
          password
        });
        setIsDirectPaymentOpen(true);
        onShowToast(`¡Bodega registrada! Por favor completa tu pago para activar tu cuenta.`, 'payments');
        return;
      }

      onShowToast(`¡Bienvenido! Tu cuenta con Plan Gratuito está lista.`, 'check_circle');
      onAuthSuccess(session);
    } catch (err: any) {
      setErrorMessage(mapAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);

    if (!email.trim() || !password) {
      setErrorMessage('Por favor ingresa correo y contraseña.');
      return;
    }

    setLoading(true);
    try {
      const session = await loginWithEmail(email, password);
      const isSuper = session.user?.email?.toLowerCase() === 'williamcordovezcn@gmail.com';
      const isPending = !isSuper && (
        session.organization?.subscriptionStatus === 'pendiente_pago' ||
        session.organization?.status === 'pendiente_pago'
      );

      if (isPending) {
        // Enforce mandatory payment: block dashboard access and open payment modal
        setRegisteredPaidOrg({
          nombreNegocio: session.organization.nombre_negocio,
          email: session.organization.ownerEmail || email.trim(),
          plan: (session.organization.plan_suscripcion as any) === 'premium' ? 'premium' : 'pro',
          orgId: session.organization.id,
          session,
          password
        });
        setIsDirectPaymentOpen(true);
        setErrorMessage('⚠️ Tu cuenta está registrada con Plan ' + ((session.organization.plan_suscripcion as any) === 'premium' ? 'Premium' : 'Pro') + ' pero se encuentra Pendiente de Activación. Por favor completa tu pago o repórtalo por WhatsApp.');
        onShowToast('Tu cuenta aún está Pendiente de Activación por el Super Admin.', 'payments');
        return;
      }

      const secState = await getUserSecurityState(session.user.uid);
      if (secState.twoFactorEnabled) {
        setPending2FASession(session);
        setPending2FAPassword(password);
        setTwoFactorToken('');
        setTwoFactorBackupCode('');
        setTwoFactorError(null);
        return;
      }

      onShowToast(`¡Bienvenido de nuevo a ${session.organization.nombre_negocio}!`, 'storefront');
      onAuthSuccess(session, password);
    } catch (err: any) {
      setErrorMessage(mapAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleAuth = async () => {
    setErrorMessage(null);
    setLoading(true);
    try {
      const defaultOrgName = nombreNegocio.trim() ? nombreNegocio.trim() : undefined;
      const session = await loginWithGoogleMultiTenant(defaultOrgName);
      if (session.organization?.subscriptionStatus === 'pendiente_pago') {
        setRegisteredPaidOrg({
          nombreNegocio: session.organization.nombre_negocio,
          email: session.organization.ownerEmail || session.user.email || '',
          plan: (session.organization.plan_suscripcion as any) === 'premium' ? 'premium' : 'pro'
        });
        setIsDirectPaymentOpen(true);
        onShowToast('Tu cuenta está Pendiente de Activación por el Super Admin.', 'payments');
        return;
      }

      const secState = await getUserSecurityState(session.user.uid);
      if (secState.twoFactorEnabled) {
        setPending2FASession(session);
        setPending2FAPassword('');
        setTwoFactorToken('');
        setTwoFactorBackupCode('');
        setTwoFactorError(null);
        return;
      }

      onShowToast(`¡Bienvenido a ${session.organization.nombre_negocio}!`, 'check_circle');
      onAuthSuccess(session);
    } catch (err: any) {
      setErrorMessage(mapAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleVerify2FALogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pending2FASession) return;
    setTwoFactorError(null);
    setVerifying2FA(true);
    try {
      await verifyTwoFactorCodeForUser({
        uid: pending2FASession.user.uid,
        token: !useBackupCode ? twoFactorToken.trim() : undefined,
        backupCode: useBackupCode ? twoFactorBackupCode.trim() : undefined
      });
      const verifiedSession = pending2FASession;
      const verifiedPwd = pending2FAPassword;
      setPending2FASession(null);
      setPending2FAPassword('');
      onShowToast(`¡Verificación 2FA exitosa! Bienvenido a ${verifiedSession.organization.nombre_negocio}.`, 'verified_user');
      onAuthSuccess(verifiedSession, verifiedPwd);
    } catch (err: any) {
      setTwoFactorError(err?.message || 'Código inválido.');
    } finally {
      setVerifying2FA(false);
    }
  };

  const handleCancel2FALogin = async () => {
    setPending2FASession(null);
    setPending2FAPassword('');
    await authLogout().catch(() => {});
  };

  return (
    <div className="min-h-screen bg-[#FAF8F5] flex flex-col justify-center py-10 px-4 sm:px-6 lg:px-8">
      {/* Return to Landing Page */}
      <div className="sm:mx-auto sm:w-full sm:max-w-md mb-2 text-left">
        <button
          type="button"
          onClick={() => onNavigate('/')}
          className="inline-flex items-center gap-1.5 text-xs font-bold text-[#554336] hover:text-[#8d4b00] transition-colors cursor-pointer bg-white px-3 py-1.5 rounded-xl border border-[#E8E2D8] shadow-2xs"
        >
          <span className="material-symbols-outlined text-[16px]">arrow_back</span>
          <span>Volver a la página principal</span>
        </button>
      </div>

      {/* SaaS Brand Header */}
      <div className="sm:mx-auto sm:w-full sm:max-w-md text-center">
        <div
          className="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-[#ffdcc3] text-[#8d4b00] shadow-sm mb-3 cursor-pointer"
          onClick={() => onNavigate('/')}
          title="Ir a inicio"
        >
          <span className="material-symbols-outlined text-[32px]">edit_note</span>
        </div>
        <div className="flex items-center justify-center gap-2">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-[#111c2d] tracking-tight">
            Cuaderno Digital
          </h2>
          <span className="px-2.5 py-0.5 rounded-full bg-[#ffdcc3] text-[#8d4b00] text-xs font-black tracking-wide">
            Bodega Digital
          </span>
        </div>
        <p className="mt-1 text-xs sm:text-sm text-[#554336]">
          {mode === 'register'
            ? 'Crea la cuenta de tu bodega o negocio y comienza al instante'
            : 'Accede al panel contable y mostrador de tu bodega'}
        </p>
      </div>

      {/* Main Auth Card Container */}
      <div className="mt-6 sm:mx-auto sm:w-full sm:max-w-lg">
        <div className="bg-white py-8 px-5 sm:px-10 shadow-md rounded-2xl border border-[#E8E2D8]">
          
          {pending2FASession ? (
            <form onSubmit={handleVerify2FALogin} className="space-y-5 animate-in fade-in py-1">
              <div className="text-center space-y-2">
                <div className="w-14 h-14 rounded-2xl bg-emerald-100 text-emerald-700 flex items-center justify-center mx-auto shadow-sm">
                  <span className="material-symbols-outlined text-[30px]">verified_user</span>
                </div>
                <h3 className="text-lg font-black text-[#111c2d]">
                  Verificación en 2 Pasos (2FA)
                </h3>
                <p className="text-xs text-[#554336]">
                  Ingresa el código de 6 dígitos de tu app autenticadora para{' '}
                  <strong>{pending2FASession.user?.email}</strong>
                </p>
              </div>

              {twoFactorError && (
                <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl text-xs font-medium flex items-center gap-2">
                  <span className="material-symbols-outlined text-[18px] text-rose-600 shrink-0">error</span>
                  <span>{twoFactorError}</span>
                </div>
              )}

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs font-bold text-[#111c2d]">
                    {useBackupCode ? 'Código de Respaldo' : 'Código del Autenticador'}
                  </label>
                  <button
                    type="button"
                    onClick={() => setUseBackupCode((prev) => !prev)}
                    className="text-[11px] font-bold text-[#8d4b00] hover:underline cursor-pointer"
                  >
                    {useBackupCode ? 'Usar código de 6 dígitos' : '¿Sin teléfono? Usar código de respaldo'}
                  </button>
                </div>

                {!useBackupCode ? (
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    autoFocus
                    value={twoFactorToken}
                    onChange={(e) => setTwoFactorToken(e.target.value.replace(/\D/g, ''))}
                    placeholder="000000"
                    className="w-full px-4 py-3 bg-[#FAF8F5] border border-[#dbc2b0] rounded-xl text-lg font-mono font-black tracking-widest text-center text-[#111c2d] focus:outline-none focus:border-[#006c4a] focus:bg-white"
                  />
                ) : (
                  <input
                    type="text"
                    required
                    autoFocus
                    value={twoFactorBackupCode}
                    onChange={(e) => setTwoFactorBackupCode(e.target.value.toUpperCase())}
                    placeholder="Ej. A1B2-C3D4"
                    className="w-full px-4 py-3 bg-[#FAF8F5] border border-[#dbc2b0] rounded-xl text-sm font-mono font-bold tracking-wider text-center text-[#111c2d] focus:outline-none focus:border-[#006c2d] focus:bg-white"
                  />
                )}
              </div>

              <div className="flex gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={handleCancel2FALogin}
                  className="px-4 py-2.5 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={verifying2FA}
                  className="flex-1 py-2.5 px-4 rounded-xl bg-[#006c4a] hover:bg-[#005238] text-white text-xs font-black shadow-md transition-all cursor-pointer disabled:opacity-50"
                >
                  {verifying2FA ? 'Verificando...' : 'Verificar y Entrar'}
                </button>
              </div>
            </form>
          ) : registeredPaidOrg ? (
            <div className="space-y-4 text-center animate-in fade-in py-2">
              <div className="w-16 h-16 rounded-2xl bg-amber-100 text-amber-800 flex items-center justify-center mx-auto shadow-sm">
                <span className="material-symbols-outlined text-[36px] animate-pulse">schedule</span>
              </div>
              <div>
                <span className="inline-block px-3 py-1 rounded-full text-xs font-black uppercase tracking-wider bg-amber-100 text-amber-800 border border-amber-300 mb-2">
                  Plan {registeredPaidOrg.plan.toUpperCase()} • Activación Requerida
                </span>
                <h3 className="text-xl font-black text-[#111c2d]">
                  ¡Bodega Registrada con Éxito!
                </h3>
                <p className="text-xs text-[#554336] mt-1 leading-relaxed">
                  Tu comercio <strong>"{registeredPaidOrg.nombreNegocio}"</strong> está guardado en el sistema con estado <strong>Pendiente de Pago</strong>.
                </p>
              </div>

              <div className="p-3.5 bg-amber-50 border border-amber-200/80 rounded-2xl text-xs text-amber-900 text-left space-y-1.5">
                <div className="flex items-center gap-1.5 font-bold">
                  <span className="material-symbols-outlined text-[17px] text-amber-700">verified_user</span>
                  <span>Verificación por el Super Admin</span>
                </div>
                <p className="text-[11px] text-[#554336] leading-relaxed">
                  Por políticas de seguridad, el acceso al panel contable para planes Pro y Premium requiere confirmar tu pago vía Pago Móvil, Binance Pay o Zinli.
                </p>
              </div>

              <div className="flex items-center justify-center gap-2 py-2 px-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl text-[11px] font-bold">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping" />
                <span>Sincronización en vivo activa: Tu pantalla se desbloqueará en el mismo segundo en que se active tu plan</span>
              </div>

              <button
                type="button"
                onClick={() => setIsDirectPaymentOpen(true)}
                className="w-full py-3.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs sm:text-sm font-black shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer active:scale-95"
              >
                <span className="material-symbols-outlined text-[20px]">payments</span>
                Ver Datos de Pago y Reportar por WhatsApp
              </button>

              <button
                type="button"
                onClick={() => {
                  setRegisteredPaidOrg(null);
                  switchMode('login');
                }}
                className="text-xs font-bold text-[#8d4b00] hover:underline cursor-pointer block mx-auto pt-2"
              >
                ← Volver a Iniciar Sesión con otra cuenta
              </button>
            </div>
          ) : (
            <>
          {/* Error Banner */}
          {errorMessage && (
            <div className="mb-5 p-3.5 rounded-xl bg-[#ffdad6] border border-[#ba1a1a]/30 text-[#ba1a1a] text-xs font-semibold flex items-start gap-2 animate-in fade-in">
              <span className="material-symbols-outlined text-[18px] shrink-0">error</span>
              <span>{errorMessage}</span>
            </div>
          )}

          {/* FORM: REGISTER NUEVO NEGOCIO */}
          {mode === 'register' && (
            <form onSubmit={handleRegister} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-[#111c2d] mb-1">
                  Nombre del Negocio / Bodega <span className="text-[#ba1a1a]">*</span>
                </label>
                <div className="relative">
                  <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-[#554336]">
                    <span className="material-symbols-outlined text-[18px]">store</span>
                  </span>
                  <input
                    type="text"
                    required
                    value={nombreNegocio}
                    onChange={(e) => setNombreNegocio(e.target.value)}
                    placeholder="Ej. Bodega La Milagrosa, Víveres Los Andes"
                    className="w-full pl-9 pr-3 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] placeholder-[#8d7c71] focus:outline-none focus:border-[#8d4b00] focus:bg-white transition-colors"
                  />
                </div>
                <p className="text-[10px] text-[#554336] mt-0.5">
                  Configuración rápida y privada para tu comercio.
                </p>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#111c2d] mb-1">
                  Nombre del Dueño o Administrador <span className="text-[#ba1a1a]">*</span>
                </label>
                <div className="relative">
                  <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-[#554336]">
                    <span className="material-symbols-outlined text-[18px]">person</span>
                  </span>
                  <input
                    type="text"
                    required
                    value={nombreUsuario}
                    onChange={(e) => setNombreUsuario(e.target.value)}
                    placeholder="Ej. Juan Pérez"
                    className="w-full pl-9 pr-3 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] placeholder-[#8d7c71] focus:outline-none focus:border-[#8d4b00] focus:bg-white transition-colors"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#111c2d] mb-1">
                  Correo Electrónico <span className="text-[#ba1a1a]">*</span>
                </label>
                <div className="relative">
                  <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-[#554336]">
                    <span className="material-symbols-outlined text-[18px]">mail</span>
                  </span>
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="bodega@ejemplo.com"
                    className="w-full pl-9 pr-3 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] placeholder-[#8d7c71] focus:outline-none focus:border-[#8d4b00] focus:bg-white transition-colors"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-[#111c2d] mb-1">
                    Contraseña <span className="text-[#ba1a1a]">*</span>
                  </label>
                  <div className="relative">
                    <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-[#554336]">
                      <span className="material-symbols-outlined text-[18px]">lock</span>
                    </span>
                    <input
                      type="password"
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Mínimo 6 caracteres"
                      className="w-full pl-9 pr-3 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] placeholder-[#8d7c71] focus:outline-none focus:border-[#8d4b00] focus:bg-white transition-colors"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#111c2d] mb-1">
                    Confirmar Contraseña <span className="text-[#ba1a1a]">*</span>
                  </label>
                  <div className="relative">
                    <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-[#554336]">
                      <span className="material-symbols-outlined text-[18px]">verified_user</span>
                    </span>
                    <input
                      type="password"
                      required
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Repite la contraseña"
                      className="w-full pl-9 pr-3 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] placeholder-[#8d7c71] focus:outline-none focus:border-[#8d4b00] focus:bg-white transition-colors"
                    />
                  </div>
                </div>
              </div>

              {/* Plan de Suscripción Selector */}
              <div>
                <label className="block text-xs font-bold text-[#111c2d] mb-1.5">
                  Plan de Suscripción Inicial
                </label>
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setPlanSuscripcion('gratuito')}
                    className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                      planSuscripcion === 'gratuito'
                        ? 'border-[#8d4b00] bg-[#ffdcc3]/30 text-[#8d4b00]'
                        : 'border-[#E8E2D8] bg-[#FAF8F5] text-[#554336] hover:bg-white'
                    }`}
                  >
                    <div className="font-extrabold text-[11px] leading-tight">Plan Gratuito</div>
                    <div className="text-[10px] text-[#006c4a] font-bold">$0 / mes</div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setPlanSuscripcion('pro')}
                    className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                      planSuscripcion === 'pro'
                        ? 'border-[#8d4b00] bg-[#ffdcc3]/30 text-[#8d4b00]'
                        : 'border-[#E8E2D8] bg-[#FAF8F5] text-[#554336] hover:bg-white'
                    }`}
                  >
                    <div className="font-extrabold text-[11px] leading-tight">Plan Pro</div>
                    <div className="text-[10px] text-[#8d4b00] font-bold">$9.99 / mes</div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setPlanSuscripcion('premium')}
                    className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                      planSuscripcion === 'premium'
                        ? 'border-[#8d4b00] bg-[#ffdcc3]/30 text-[#8d4b00]'
                        : 'border-[#E8E2D8] bg-[#FAF8F5] text-[#554336] hover:bg-white'
                    }`}
                  >
                    <div className="font-extrabold text-[11px] leading-tight">Plan Premium</div>
                    <div className="text-[10px] text-[#8d4b00] font-bold">$19.99 / mes</div>
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full py-3 px-4 rounded-xl bg-[#8d4b00] hover:bg-[#b15f00] text-white text-xs sm:text-sm font-extrabold shadow-sm transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
              >
                {loading ? (
                  <>
                    <span className="material-symbols-outlined text-[18px] animate-spin">refresh</span>
                    Registrando negocio...
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[18px]">rocket_launch</span>
                    Registrar Bodega y Comenzar
                  </>
                )}
              </button>
            </form>
          )}

          {/* FORM: LOGIN */}
          {mode === 'login' && (
            <div className="space-y-4">
              <form onSubmit={handleLogin} className="space-y-4">
                <div>
                  <label className="block text-xs font-bold text-[#111c2d] mb-1">
                    Correo Electrónico
                  </label>
                  <div className="relative">
                    <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-[#554336]">
                      <span className="material-symbols-outlined text-[18px]">mail</span>
                    </span>
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="tucorreo@ejemplo.com"
                      autoComplete="email"
                      className="w-full pl-9 pr-3 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] placeholder-[#8d7c71] focus:outline-none focus:border-[#8d4b00] focus:bg-white transition-colors"
                    />
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-xs font-bold text-[#111c2d]">
                      Contraseña
                    </label>
                  </div>
                  <div className="relative">
                    <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-[#554336]">
                      <span className="material-symbols-outlined text-[18px]">lock</span>
                    </span>
                    <input
                      type="password"
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Tu contraseña secreta"
                      autoComplete="current-password"
                      className="w-full pl-9 pr-3 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] placeholder-[#8d7c71] focus:outline-none focus:border-[#8d4b00] focus:bg-white transition-colors"
                    />
                  </div>
                  <div className="mt-1.5 text-right">
                    <button
                      type="button"
                      onClick={() => {
                        setResetEmail(email.trim());
                        setResetSuccessMessage(null);
                        setResetErrorMessage(null);
                        setIsResetPasswordOpen(true);
                      }}
                      className="text-[11px] font-bold text-[#8d4b00] hover:text-[#b15f00] hover:underline cursor-pointer transition-colors"
                    >
                      ¿Olvidaste tu contraseña?
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full py-3 px-4 rounded-xl bg-[#8d4b00] hover:bg-[#b15f00] text-white text-xs sm:text-sm font-extrabold shadow-sm transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {loading ? (
                    <>
                      <span className="material-symbols-outlined text-[18px] animate-spin">refresh</span>
                      Verificando credenciales...
                    </>
                  ) : (
                    <>
                      <span className="material-symbols-outlined text-[18px]">login</span>
                      Entrar al Sistema
                    </>
                  )}
                </button>
              </form>
            </div>
          )}

          {/* Social Divider */}
          <div className="mt-5 relative">
            <div className="absolute inset-0 flex items-center">
              <div className="w-full border-t border-[#E8E2D8]" />
            </div>
            <div className="relative flex justify-center text-[11px] uppercase">
              <span className="bg-white px-3 text-[#554336] font-bold">O también</span>
            </div>
          </div>

          {/* Google Auth Button */}
          <div className="mt-4">
            <button
              type="button"
              onClick={handleGoogleAuth}
              disabled={loading}
              className="w-full py-2.5 px-4 rounded-xl border border-[#dbc2b0]/50 bg-white hover:bg-[#FAF8F5] text-[#111c2d] text-xs font-bold transition-all flex items-center justify-center gap-2 shadow-2xs cursor-pointer disabled:opacity-50"
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24">
                <path
                  fill="#4285F4"
                  d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                />
                <path
                  fill="#34A853"
                  d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
                />
                <path
                  fill="#EA4335"
                  d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
                />
              </svg>
              <span>Continuar con Google</span>
            </button>
          </div>

          {/* Direct Sales WhatsApp Notice */}
          <div className="mt-5 text-center text-xs text-[#554336] pt-3 border-t border-[#f0ebe3]">
            <p>
              ¿Aún no tienes una cuenta para tu negocio?{' '}
              <a
                href="https://wa.me/584241289468?text=Hola%20William%2C%20quiero%20solicitar%20una%20cuenta%20para%20mi%20bodega."
                target="_blank"
                rel="noopener noreferrer"
                className="font-bold text-emerald-700 hover:text-emerald-800 hover:underline inline-flex items-center gap-1"
              >
                <span>📲 Solicita tu acceso por WhatsApp</span>
              </a>
            </p>
          </div>
          </>
          )}
        </div>

        {/* Feature Badges */}
        <div className="mt-6 grid grid-cols-3 gap-2 text-center text-[10px] text-[#554336]">
          <div className="p-2 rounded-xl bg-white border border-[#E8E2D8]">
            <span className="material-symbols-outlined text-[16px] text-[#006c4a] block mb-0.5">
              shield
            </span>
            <span className="font-bold">Máxima Seguridad</span>
            <div className="text-[9px] opacity-75">Tus datos protegidos</div>
          </div>
          <div className="p-2 rounded-xl bg-white border border-[#E8E2D8]">
            <span className="material-symbols-outlined text-[16px] text-[#8d4b00] block mb-0.5">
              storefront
            </span>
            <span className="font-bold">Tu Inventario</span>
            <div className="text-[9px] opacity-75">Listo para comenzar</div>
          </div>
          <div className="p-2 rounded-xl bg-white border border-[#E8E2D8]">
            <span className="material-symbols-outlined text-[16px] text-[#006c4a] block mb-0.5">
              currency_exchange
            </span>
            <span className="font-bold">Multi-Moneda</span>
            <div className="text-[9px] opacity-75">USD y Bs (BCV)</div>
          </div>
        </div>
      </div>

      {/* Modal: Recuperación de Contraseña */}
      {isResetPasswordOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/65 backdrop-blur-xs animate-in fade-in duration-200">
          <div
            className="bg-white rounded-3xl max-w-md w-full overflow-hidden shadow-2xl border border-[#E8E2D8] flex flex-col animate-in zoom-in-95 duration-200"
            role="dialog"
            aria-modal="true"
          >
            {/* Modal Header */}
            <div className="bg-gradient-to-r from-[#ffdcc3] via-[#fff1e5] to-white p-5 border-b border-[#E8E2D8] flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-[#8d4b00] text-white flex items-center justify-center shadow-md shrink-0">
                  <span className="material-symbols-outlined text-[22px]">lock_reset</span>
                </div>
                <div>
                  <h3 className="text-base font-black font-heading text-[#111c2d]">
                    Recuperar Contraseña
                  </h3>
                  <p className="text-[11px] text-[#554336]">
                    Restablece el acceso a tu cuenta fácilmente
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsResetPasswordOpen(false)}
                className="w-8 h-8 rounded-full bg-white/80 hover:bg-white text-[#554336] hover:text-[#111c2d] flex items-center justify-center transition-colors shadow-2xs cursor-pointer"
                title="Cerrar ventana"
              >
                <span className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 sm:p-6 space-y-4">
              {resetSuccessMessage ? (
                <div className="space-y-4 text-center py-2">
                  <div className="w-12 h-12 rounded-2xl bg-emerald-100 text-emerald-800 flex items-center justify-center mx-auto shadow-sm">
                    <span className="material-symbols-outlined text-[28px]">mark_email_read</span>
                  </div>
                  <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-900 font-medium">
                    {resetSuccessMessage}
                  </div>
                  <p className="text-[11px] text-[#554336]">
                    Revisa tu bandeja de entrada o la carpeta de spam para seguir las instrucciones del enlace.
                  </p>
                  <button
                    type="button"
                    onClick={() => setIsResetPasswordOpen(false)}
                    className="w-full py-2.5 px-4 rounded-xl bg-[#8d4b00] hover:bg-[#b15f00] text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
                  >
                    Entendido, volver al inicio de sesión
                  </button>
                </div>
              ) : (
                <form onSubmit={handleSendPasswordReset} className="space-y-4">
                  {/* Method Selector */}
                  <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-[#FAF8F5] border border-[#E8E2D8]">
                    <button
                      type="button"
                      onClick={() => {
                        setResetMethod('email_link');
                        setResetErrorMessage(null);
                      }}
                      className={`py-2 px-2.5 rounded-lg text-[11px] font-extrabold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                        resetMethod === 'email_link'
                          ? 'bg-[#8d4b00] text-white shadow-xs'
                          : 'text-[#554336] hover:text-[#111c2d]'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[15px]">mail</span>
                      <span>Enlace al Correo</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setResetMethod('provisional');
                        setResetErrorMessage(null);
                      }}
                      className={`py-2 px-2.5 rounded-lg text-[11px] font-extrabold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                        resetMethod === 'provisional'
                          ? 'bg-[#111c2d] text-white shadow-xs'
                          : 'text-[#554336] hover:text-[#111c2d]'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[15px]">key</span>
                      <span>Clave Provisional</span>
                    </button>
                  </div>

                  <p className="text-xs text-[#554336] leading-relaxed">
                    {resetMethod === 'email_link'
                      ? 'Ingresa el correo electrónico de tu cuenta. Te enviaremos un enlace oficial para cambiar tu contraseña.'
                      : 'Generaremos una contraseña provisional temporal enviada a tu correo o WhatsApp registrado. Al iniciar sesión, el sistema te obligará a cambiarla.'}
                  </p>

                  {resetErrorMessage && (
                    <div className="p-3 bg-red-50 border border-red-200 text-red-800 rounded-xl text-xs font-medium flex items-center gap-2">
                      <span className="material-symbols-outlined text-[18px] text-red-600 shrink-0">error</span>
                      <span>{resetErrorMessage}</span>
                    </div>
                  )}

                  <div>
                    <label className="block text-xs font-bold text-[#111c2d] mb-1">
                      Correo Electrónico
                    </label>
                    <div className="relative">
                      <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-[#554336]">
                        <span className="material-symbols-outlined text-[18px]">mail</span>
                      </span>
                      <input
                        type="email"
                        required
                        value={resetEmail}
                        onChange={(e) => setResetEmail(e.target.value)}
                        placeholder="tucorreo@ejemplo.com"
                        autoComplete="email"
                        className="w-full pl-9 pr-3 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] placeholder-[#8d7c71] focus:outline-none focus:border-[#8d4b00] focus:bg-white transition-colors"
                      />
                    </div>
                  </div>

                  <div className="flex gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setIsResetPasswordOpen(false)}
                      className="flex-1 py-2.5 px-4 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold transition-colors cursor-pointer"
                    >
                      Cancelar
                    </button>
                    <button
                      type="submit"
                      disabled={resetLoading}
                      className="flex-1 py-2.5 px-4 rounded-xl bg-[#8d4b00] hover:bg-[#b15f00] text-white text-xs font-bold shadow-xs transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      {resetLoading ? (
                        <>
                          <span className="material-symbols-outlined text-[16px] animate-spin">refresh</span>
                          Procesando...
                        </>
                      ) : (
                        <>
                          <span className="material-symbols-outlined text-[16px]">
                            {resetMethod === 'provisional' ? 'key' : 'send'}
                          </span>
                          {resetMethod === 'provisional' ? 'Enviar Clave Provisional' : 'Enviar Enlace'}
                        </>
                      )}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Direct Payment Modal */}
      <DirectPaymentModal
        isOpen={isDirectPaymentOpen}
        onClose={() => setIsDirectPaymentOpen(false)}
        bcvRate={bcvRate}
        initialPlan={registeredPaidOrg?.plan || (planSuscripcion === 'premium' ? 'premium' : 'pro')}
        defaultStoreName={registeredPaidOrg?.nombreNegocio || nombreNegocio}
        defaultEmail={registeredPaidOrg?.email || email}
        onPaymentReported={() => {
          onShowToast('¡Reporte enviado! El Super Admin activará tu cuenta tras confirmar los fondos.', 'chat');
        }}
      />
    </div>
  );
};
