import React, { useState } from 'react';
import { completeForcedPasswordChange } from '../firebase/authService';

interface ForcePasswordChangeModalProps {
  isOpen: boolean;
  userId: string;
  userEmail: string;
  userName: string;
  tempPasswordUsed?: string;
  onSuccess: () => void;
  onLogout: () => void;
  onShowToast: (msg: string, icon?: string) => void;
}

export const ForcePasswordChangeModal: React.FC<ForcePasswordChangeModalProps> = ({
  isOpen,
  userId,
  userEmail,
  userName,
  tempPasswordUsed = '',
  onSuccess,
  onLogout,
  onShowToast
}) => {
  const [currentTempPassword, setCurrentTempPassword] = useState(tempPasswordUsed);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (newPassword.length < 6) {
      setError('Tu nueva contraseña debe tener al menos 6 caracteres.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('Las contraseñas nuevas no coinciden.');
      return;
    }

    setIsSaving(true);
    try {
      await completeForcedPasswordChange({
        uid: userId,
        email: userEmail,
        currentTempPassword,
        newPassword
      });
      onShowToast('¡Contraseña definitiva guardada con éxito!', 'verified_user');
      onSuccess();
    } catch (err: any) {
      setError(err?.message || 'No se pudo actualizar la contraseña.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
    >
      <div className="bg-white rounded-3xl max-w-md w-full overflow-hidden shadow-2xl border border-[#E8E2D8]">
        <div className="bg-gradient-to-r from-[#8d4b00] to-[#b15f00] text-white p-6">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-white/20 flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[26px]">lock_reset</span>
            </div>
            <div>
              <h2 className="text-lg font-black">Cambio de Contraseña Obligatorio</h2>
              <p className="text-xs text-amber-100">
                Ingresaste con una contraseña provisional ({userName})
              </p>
            </div>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
            Por seguridad, debes crear una contraseña personal nueva antes de entrar a tu panel de bodega.
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium flex items-center gap-2">
              <span className="material-symbols-outlined text-[18px] text-rose-600 shrink-0">error</span>
              <span>{error}</span>
            </div>
          )}

          {!tempPasswordUsed && (
            <div>
              <label className="block text-xs font-bold text-[#111c2d] mb-1">
                Contraseña Provisional Actual
              </label>
              <input
                type="password"
                required
                value={currentTempPassword}
                onChange={(e) => setCurrentTempPassword(e.target.value)}
                placeholder="Contraseña provisional recibida"
                className="w-full px-3.5 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] focus:outline-none focus:border-[#8d4b00]"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-[#111c2d] mb-1">
              Nueva Contraseña Definitiva
            </label>
            <input
              type="password"
              required
              minLength={6}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="Mínimo 6 caracteres"
              autoComplete="new-password"
              className="w-full px-3.5 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] focus:outline-none focus:border-[#8d4b00]"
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
              placeholder="Repite tu nueva contraseña"
              autoComplete="new-password"
              className="w-full px-3.5 py-2.5 bg-[#FAF8F5] border border-[#E8E2D8] rounded-xl text-xs font-semibold text-[#111c2d] focus:outline-none focus:border-[#8d4b00]"
            />
          </div>

          <div className="flex items-center gap-2 pt-2">
            <button
              type="button"
              onClick={onLogout}
              className="px-4 py-2.5 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold cursor-pointer"
            >
              Salir
            </button>
            <button
              type="submit"
              disabled={isSaving}
              className="flex-1 py-2.5 px-4 rounded-xl bg-[#006c4a] hover:bg-[#005238] text-white text-xs font-black shadow-sm transition-all cursor-pointer disabled:opacity-50"
            >
              {isSaving ? 'Guardando...' : 'Guardar Contraseña y Entrar'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
