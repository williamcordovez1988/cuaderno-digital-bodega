import React, { useState, useEffect } from 'react';
import { UserProfile, Organization, isSuperAdmin } from '../firebase/types';
import {
  getUserSecurityState,
  setupTwoFactor,
  enableTwoFactor,
  disableTwoFactor,
  changePasswordWithSecurity,
  UserSecurityState
} from '../firebase/authService';

interface ProfileSecurityModalProps {
  isOpen: boolean;
  onClose: () => void;
  userId: string;
  userEmail: string;
  userName: string;
  userProfile?: UserProfile | null;
  organization?: Organization | null;
  onShowToast: (msg: string, icon?: string) => void;
}

export const ProfileSecurityModal: React.FC<ProfileSecurityModalProps> = ({
  isOpen,
  onClose,
  userId,
  userEmail,
  userName,
  userProfile,
  organization,
  onShowToast
}) => {
  const [activeTab, setActiveTab] = useState<'password' | '2fa'>('password');
  const [securityState, setSecurityState] = useState<UserSecurityState>({
    twoFactorEnabled: false,
    twoFactorMethod: 'totp',
    mustChangePassword: false
  });
  const [loadingState, setLoadingState] = useState(true);

  // Change password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [totpCodeForPwd, setTotpCodeForPwd] = useState('');
  const [useBackupForPwd, setUseBackupForPwd] = useState(false);
  const [backupCodeForPwd, setBackupCodeForPwd] = useState('');
  const [pwdError, setPwdError] = useState<string | null>(null);
  const [pwdSuccess, setPwdSuccess] = useState<string | null>(null);
  const [isSavingPwd, setIsSavingPwd] = useState(false);

  // 2FA setup state
  const [setupData, setSetupData] = useState<{
    secret: string;
    otpauthUri: string;
    qrDataUrl: string;
    backupCodes: string[];
  } | null>(null);
  const [verifyEnableCode, setVerifyEnableCode] = useState('');
  const [disableCode, setDisableCode] = useState('');
  const [savedBackupCodes, setSavedBackupCodes] = useState<string[] | null>(null);
  const [twoFactorError, setTwoFactorError] = useState<string | null>(null);
  const [isProcessing2FA, setIsProcessing2FA] = useState(false);

  useEffect(() => {
    if (!isOpen || !userId) return;
    setLoadingState(true);
    setPwdError(null);
    setPwdSuccess(null);
    setTwoFactorError(null);
    setSetupData(null);
    setSavedBackupCodes(null);

    getUserSecurityState(userId)
      .then((state) => setSecurityState(state))
      .finally(() => setLoadingState(false));
  }, [isOpen, userId]);

  if (!isOpen) return null;

  const isCreator = isSuperAdmin(userEmail);
  const roleLabel = isCreator
    ? 'Super Admin'
    : userProfile?.rol === 'dueño' || userProfile?.rol === 'dueno'
    ? 'Dueño de Bodega'
    : userProfile?.rol === 'administrador'
    ? 'Administrador'
    : 'Bodeguero / Cajero';

  const handleChangePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdError(null);
    setPwdSuccess(null);

    if (!currentPassword) {
      setPwdError('Ingresa tu contraseña actual.');
      return;
    }
    if (newPassword.length < 6) {
      setPwdError('La nueva contraseña debe tener al menos 6 caracteres.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwdError('Las contraseñas nuevas no coinciden.');
      return;
    }
    if (securityState.twoFactorEnabled && !useBackupForPwd && !/^\d{6}$/.test(totpCodeForPwd.trim())) {
      setPwdError('Ingresa el código de 6 dígitos de tu aplicación autenticadora.');
      return;
    }
    if (securityState.twoFactorEnabled && useBackupForPwd && !backupCodeForPwd.trim()) {
      setPwdError('Ingresa un código de respaldo válido.');
      return;
    }

    setIsSavingPwd(true);
    try {
      await changePasswordWithSecurity({
        uid: userId,
        email: userEmail,
        currentPassword,
        newPassword,
        totpCode: securityState.twoFactorEnabled && !useBackupForPwd ? totpCodeForPwd.trim() : undefined,
        backupCode: securityState.twoFactorEnabled && useBackupForPwd ? backupCodeForPwd.trim() : undefined
      });
      setPwdSuccess('Contraseña actualizada de forma segura.');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setTotpCodeForPwd('');
      setBackupCodeForPwd('');
      onShowToast('¡Contraseña actualizada con éxito!', 'verified_user');
    } catch (err: any) {
      setPwdError(err?.message || 'Error al cambiar la contraseña.');
    } finally {
      setIsSavingPwd(false);
    }
  };

  const handleStart2FASetup = async () => {
    setTwoFactorError(null);
    setIsProcessing2FA(true);
    try {
      const data = await setupTwoFactor(userEmail);
      setSetupData(data);
    } catch (err: any) {
      setTwoFactorError(err?.message || 'Error iniciando configuración 2FA.');
    } finally {
      setIsProcessing2FA(false);
    }
  };

  const handleConfirmEnable2FA = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!setupData) return;
    setTwoFactorError(null);

    if (!/^\d{6}$/.test(verifyEnableCode.trim())) {
      setTwoFactorError('Ingresa el código de 6 dígitos que muestra tu autenticador.');
      return;
    }

    setIsProcessing2FA(true);
    try {
      const codes = await enableTwoFactor({
        uid: userId,
        secret: setupData.secret,
        token: verifyEnableCode.trim(),
        backupCodes: setupData.backupCodes
      });
      setSecurityState((prev) => ({
        ...prev,
        twoFactorEnabled: true,
        twoFactorSecret: setupData.secret,
        backupCodes: codes
      }));
      setSavedBackupCodes(codes);
      setSetupData(null);
      setVerifyEnableCode('');
      onShowToast('¡Autenticación en 2 pasos (2FA) activada!', 'security');
    } catch (err: any) {
      setTwoFactorError(err?.message || 'Código inválido.');
    } finally {
      setIsProcessing2FA(false);
    }
  };

  const handleDisable2FA = async (e: React.FormEvent) => {
    e.preventDefault();
    setTwoFactorError(null);
    if (!/^\d{6}$/.test(disableCode.trim())) {
      setTwoFactorError('Ingresa el código actual de 6 dígitos de tu autenticador para desactivar el 2FA.');
      return;
    }

    setIsProcessing2FA(true);
    try {
      await disableTwoFactor({ uid: userId, token: disableCode.trim() });
      setSecurityState((prev) => ({
        ...prev,
        twoFactorEnabled: false,
        twoFactorSecret: '',
        backupCodes: []
      }));
      setDisableCode('');
      setSavedBackupCodes(null);
      onShowToast('Autenticación en 2 pasos desactivada', 'info');
    } catch (err: any) {
      setTwoFactorError(err?.message || 'Error desactivando 2FA.');
    } finally {
      setIsProcessing2FA(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto animate-in fade-in duration-150"
      role="dialog"
      aria-modal="true"
    >
      <div className="bg-white rounded-3xl max-w-xl w-full shadow-2xl border border-[#E8E2D8] overflow-hidden my-6 animate-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="bg-gradient-to-r from-[#111c2d] via-[#1a2b44] to-[#111c2d] text-white p-5 sm:p-6 flex items-center justify-between">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-[#8d4b00] to-amber-500 text-white flex items-center justify-center font-black text-lg shadow-md shrink-0">
              {userName.trim().charAt(0).toUpperCase() || 'U'}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base sm:text-lg font-black truncate">{userName}</h2>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-amber-400/20 text-amber-300 border border-amber-400/30">
                  {roleLabel}
                </span>
              </div>
              <p className="text-xs text-slate-300 truncate">{userEmail}</p>
              {organization?.nombre_negocio && !isCreator && (
                <p className="text-[11px] text-emerald-300 font-semibold truncate">
                  Bodega: {organization.nombre_negocio}
                </p>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-colors cursor-pointer shrink-0"
            title="Cerrar"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="flex border-b border-[#E8E2D8] bg-[#FAF8F5] px-4 pt-3 gap-2">
          <button
            type="button"
            onClick={() => setActiveTab('password')}
            className={`px-4 py-2.5 text-xs font-extrabold rounded-t-xl border-b-2 transition-all flex items-center gap-1.5 cursor-pointer ${
              activeTab === 'password'
                ? 'bg-white text-[#8d4b00] border-[#8d4b00]'
                : 'text-[#554336] border-transparent hover:text-[#111c2d]'
            }`}
          >
            <span className="material-symbols-outlined text-[17px]">key</span>
            <span>Cambiar Contraseña</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('2fa')}
            className={`px-4 py-2.5 text-xs font-extrabold rounded-t-xl border-b-2 transition-all flex items-center gap-1.5 cursor-pointer ${
              activeTab === '2fa'
                ? 'bg-white text-[#006c4a] border-[#006c4a]'
                : 'text-[#554336] border-transparent hover:text-[#111c2d]'
            }`}
          >
            <span className="material-symbols-outlined text-[17px]">verified_user</span>
            <span>Autenticador (2FA)</span>
            <span
              className={`ml-1 px-1.5 py-0.5 rounded-full text-[9px] font-black uppercase ${
                securityState.twoFactorEnabled
                  ? 'bg-emerald-100 text-emerald-800'
                  : 'bg-amber-100 text-amber-800'
              }`}
            >
              {securityState.twoFactorEnabled ? 'Activo' : 'Inactivo'}
            </span>
          </button>
        </div>

        {/* Body */}
        <div className="p-5 sm:p-6 max-h-[70vh] overflow-y-auto">
          {loadingState ? (
            <div className="py-10 flex items-center justify-center gap-2 text-xs font-bold text-[#554336]">
              <span className="material-symbols-outlined text-[20px] animate-spin text-[#8d4b00]">refresh</span>
              Cargando configuración de seguridad...
            </div>
          ) : activeTab === 'password' ? (
            <form onSubmit={handleChangePasswordSubmit} className="space-y-4">
              {!securityState.twoFactorEnabled && (
                <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2">
                    <span className="material-symbols-outlined text-[18px] text-amber-700 shrink-0 mt-0.5">shield</span>
                    <div>
                      <strong className="block font-extrabold">Recomendación de Seguridad</strong>
                      <span className="text-[11px] text-amber-800">
                        Activa tu App Autenticadora (2FA) para proteger tu cuenta y validar cada cambio de contraseña en 2 pasos.
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('2fa')}
                    className="px-2.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-bold shrink-0 cursor-pointer"
                  >
                    Configurar 2FA
                  </button>
                </div>
              )}

              {pwdError && (
                <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl text-xs font-medium flex items-center gap-2">
                  <span className="material-symbols-outlined text-[18px] text-rose-600 shrink-0">error</span>
                  <span>{pwdError}</span>
                </div>
              )}

              {pwdSuccess && (
                <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl text-xs font-bold flex items-center gap-2">
                  <span className="material-symbols-outlined text-[18px] text-emerald-600 shrink-0">check_circle</span>
                  <span>{pwdSuccess}</span>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-[#111c2d] mb-1">
                  Contraseña Actual
                </label>
                <input
                  type="password"
                  required
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="••••••••"
                  autoComplete="current-password"
                  className="w-full px-3.5 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] focus:outline-none focus:border-[#8d4b00] focus:bg-white"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-[#111c2d] mb-1">
                    Nueva Contraseña
                  </label>
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Mín. 6 caracteres"
                    autoComplete="new-password"
                    className="w-full px-3.5 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] focus:outline-none focus:border-[#8d4b00] focus:bg-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#111c2d] mb-1">
                    Confirmar Nueva Contraseña
                  </label>
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repite la nueva clave"
                    autoComplete="new-password"
                    className="w-full px-3.5 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] focus:outline-none focus:border-[#8d4b00] focus:bg-white"
                  />
                </div>
              </div>

              {securityState.twoFactorEnabled && (
                <div className="p-4 rounded-2xl bg-emerald-50/70 border border-emerald-200 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-extrabold text-emerald-900 flex items-center gap-1.5">
                      <span className="material-symbols-outlined text-[18px]">lock</span>
                      Verificación en 2 Pasos Requerida
                    </span>
                    <button
                      type="button"
                      onClick={() => setUseBackupForPwd((prev) => !prev)}
                      className="text-[11px] font-bold text-emerald-800 hover:underline cursor-pointer"
                    >
                      {useBackupForPwd ? 'Usar código de 6 dígitos' : 'Usar código de respaldo'}
                    </button>
                  </div>

                  {!useBackupForPwd ? (
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      value={totpCodeForPwd}
                      onChange={(e) => setTotpCodeForPwd(e.target.value.replace(/\D/g, ''))}
                      placeholder="Código de 6 dígitos (ej. 123456)"
                      className="w-full px-3.5 py-2.5 bg-white border border-emerald-300 rounded-xl text-sm font-mono font-bold tracking-widest text-center text-[#111c2d] focus:outline-none focus:border-emerald-600"
                    />
                  ) : (
                    <input
                      type="text"
                      value={backupCodeForPwd}
                      onChange={(e) => setBackupCodeForPwd(e.target.value.toUpperCase())}
                      placeholder="Código de respaldo (ej. A1B2-C3D4)"
                      className="w-full px-3.5 py-2.5 bg-white border border-emerald-300 rounded-xl text-xs font-mono font-bold tracking-wider text-center text-[#111c2d] focus:outline-none focus:border-emerald-600"
                    />
                  )}
                </div>
              )}

              <button
                type="submit"
                disabled={isSavingPwd}
                className="w-full py-3 px-4 rounded-xl bg-[#8d4b00] hover:bg-[#b15f00] text-white text-xs font-black shadow-sm transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
              >
                {isSavingPwd ? (
                  <>
                    <span className="material-symbols-outlined text-[18px] animate-spin">refresh</span>
                    Actualizando de forma segura...
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[18px]">lock_reset</span>
                    Guardar Nueva Contraseña
                  </>
                )}
              </button>
            </form>
          ) : (
            <div className="space-y-4">
              {twoFactorError && (
                <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl text-xs font-medium flex items-center gap-2">
                  <span className="material-symbols-outlined text-[18px] text-rose-600 shrink-0">error</span>
                  <span>{twoFactorError}</span>
                </div>
              )}

              {savedBackupCodes && savedBackupCodes.length > 0 && (
                <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-300 space-y-2.5">
                  <div className="flex items-center gap-2 text-emerald-900 font-black text-xs">
                    <span className="material-symbols-outlined text-[20px]">verified</span>
                    <span>¡2FA Activado! Guarda tus Códigos de Respaldo</span>
                  </div>
                  <p className="text-[11px] text-emerald-800">
                    Si pierdes tu teléfono, podrás usar cada uno de estos códigos una sola vez para entrar:
                  </p>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {savedBackupCodes.map((code) => (
                      <div
                        key={code}
                        className="px-2.5 py-1.5 rounded-lg bg-white border border-emerald-200 font-mono text-xs font-bold text-center text-[#111c2d]"
                      >
                        {code}
                      </div>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(savedBackupCodes.join('\n'));
                      onShowToast('Códigos de respaldo copiados al portapapeles', 'content_copy');
                    }}
                    className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-bold cursor-pointer"
                  >
                    Copiar Códigos de Respaldo
                  </button>
                </div>
              )}

              {securityState.twoFactorEnabled ? (
                <div className="space-y-4">
                  <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center gap-3">
                    <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
                      <span className="material-symbols-outlined text-[22px]">shield_lock</span>
                    </div>
                    <div>
                      <h3 className="text-sm font-black text-emerald-900">
                        Autenticación en 2 Pasos Activa (TOTP)
                      </h3>
                      <p className="text-[11px] text-emerald-800">
                        Tu cuenta está protegida con código de verificación de 6 dígitos al iniciar sesión y al cambiar contraseña.
                      </p>
                    </div>
                  </div>

                  <form onSubmit={handleDisable2FA} className="p-4 rounded-2xl bg-[#FAF8F5] border border-[#E8E2D8] space-y-3">
                    <h4 className="text-xs font-bold text-[#111c2d]">Desactivar Autenticador (2FA)</h4>
                    <p className="text-[11px] text-[#554336]">
                      Para desactivar la protección en 2 pasos, confirma el código actual de 6 dígitos de tu aplicación autenticadora.
                    </p>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        value={disableCode}
                        onChange={(e) => setDisableCode(e.target.value.replace(/\D/g, ''))}
                        placeholder="Código 6 dígitos"
                        className="flex-1 px-3 py-2 rounded-xl border border-[#dbc2b0] bg-white text-xs font-mono font-bold tracking-widest text-center"
                      />
                      <button
                        type="submit"
                        disabled={isProcessing2FA}
                        className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                      >
                        Desactivar 2FA
                      </button>
                    </div>
                  </form>
                </div>
              ) : setupData ? (
                <form onSubmit={handleConfirmEnable2FA} className="space-y-4">
                  <div className="p-4 rounded-2xl bg-[#FAF8F5] border border-[#E8E2D8] text-center space-y-3">
                    <p className="text-xs font-bold text-[#111c2d]">
                      1. Escanea este código QR con Google Authenticator, Authy o Microsoft Authenticator
                    </p>
                    <div className="inline-block p-3 bg-white rounded-2xl border border-[#dbc2b0]/50 shadow-xs">
                      <img src={setupData.qrDataUrl} alt="QR 2FA" className="w-44 h-44 mx-auto" />
                    </div>
                    <div className="text-[11px] text-[#554336]">
                      <span className="block mb-1">¿No puedes escanear el QR? Usa esta clave manual:</span>
                      <div className="inline-flex items-center gap-2 px-3 py-1 rounded-lg bg-white border border-[#E8E2D8] font-mono text-xs font-bold text-[#111c2d]">
                        <span>{setupData.secret}</span>
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard.writeText(setupData.secret);
                            onShowToast('Clave secreta copiada', 'content_copy');
                          }}
                          className="text-[#8d4b00] hover:underline text-[10px] cursor-pointer"
                        >
                          Copiar
                        </button>
                      </div>
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-[#111c2d] mb-1">
                      2. Ingresa el código de 6 dígitos generado por tu app para confirmar:
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        required
                        value={verifyEnableCode}
                        onChange={(e) => setVerifyEnableCode(e.target.value.replace(/\D/g, ''))}
                        placeholder="000000"
                        className="flex-1 px-4 py-2.5 rounded-xl border border-[#dbc2b0] bg-[#FAF8F5] focus:bg-white text-sm font-mono font-bold tracking-widest text-center"
                      />
                      <button
                        type="submit"
                        disabled={isProcessing2FA}
                        className="px-5 py-2.5 rounded-xl bg-[#006c4a] hover:bg-[#005238] text-white text-xs font-black shadow-xs cursor-pointer disabled:opacity-50"
                      >
                        {isProcessing2FA ? 'Verificando...' : 'Confirmar y Activar'}
                      </button>
                    </div>
                  </div>
                </form>
              ) : (
                <div className="text-center py-4 space-y-4">
                  <div className="w-14 h-14 mx-auto rounded-2xl bg-[#f0f3ff] text-[#1a56db] flex items-center justify-center">
                    <span className="material-symbols-outlined text-[32px]">phonelink_lock</span>
                  </div>
                  <div>
                    <h3 className="text-sm font-black text-[#111c2d]">
                      Protege tu cuenta con Verificación en 2 Pasos
                    </h3>
                    <p className="text-xs text-[#554336] mt-1 max-w-md mx-auto leading-relaxed">
                      Vincula una app autenticadora (Google Authenticator o Authy). Se pedirá un código temporal cada vez que inicies sesión o cambies tu contraseña.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleStart2FASetup}
                    disabled={isProcessing2FA}
                    className="px-6 py-3 rounded-xl bg-[#006c4a] hover:bg-[#005238] text-white text-xs font-black shadow-md transition-all cursor-pointer inline-flex items-center gap-2"
                  >
                    <span className="material-symbols-outlined text-[18px]">qr_code_2</span>
                    <span>{isProcessing2FA ? 'Generando QR...' : 'Configurar Autenticador (QR)'}</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
