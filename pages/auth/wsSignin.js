import { useState, useEffect } from 'react';
import { useRouter } from 'next/router';
import useWsinfoStore from '@/stores/wsinfo';
import axios from 'axios';
import { WifiOffIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export default function WsSignin() {
  const [name, setName] = useState('');
  const [passcode, setPasscode] = useState('');
  const [isOnline, setIsOnline] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [showOfflineDialog, setShowOfflineDialog] = useState(false);
  const router = useRouter();
  const addWsinfo = useWsinfoStore((state) => state.addWsinfo);

  useEffect(() => {
    let removeListener;
    let active = true;

    const checkStatus = async () => {
      if (typeof window !== "undefined" && window.electronAPI?.getOnlineStatus) {
        try {
          const status = await window.electronAPI.getOnlineStatus();
          if (active) setIsOnline(status);
        } catch (error) {
          console.error("Failed to get online status:", error);
          if (active) setIsOnline(false);
        }
      }
    };

    checkStatus();
    if (typeof window !== "undefined" && window.electronAPI?.onOnlineStatusChanged) {
      removeListener = window.electronAPI.onOnlineStatusChanged((status) => {
        if (active) setIsOnline(status);
      });
    }

    return () => {
      active = false;
      if (removeListener) removeListener();
    };
  }, []);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setErrorMessage('');

    if (!isOnline) {
      setShowOfflineDialog(true);
      return;
    }

    setIsSubmitting(true);
    try {
      if (typeof window !== "undefined" && window.electronAPI?.signInWholesaler) {
        const result = await window.electronAPI.signInWholesaler(name, passcode);
        if (result?.success && result.wholesaler) {
          addWsinfo(result.wholesaler);
          router.push('/home');
          return;
        }
        setErrorMessage(result?.error || 'Invalid credentials');
        return;
      }

      const response = await axios.post('https://adeego.139-59-91-36.sslip.io/signin', {
        name,
        passcode,
      }, {
        headers: { 'Content-Type': 'application/json' },
      });

      const result = response.data;
      if (result?.wholesaler) {
        addWsinfo(result.wholesaler);
        router.push('/home');
      } else {
        setErrorMessage('Invalid credentials');
      }
    } catch (error) {
      const serverDetail = error?.response?.data?.detail;
      setErrorMessage(typeof serverDetail === 'string' ? serverDetail : 'Unable to sign in. Check credentials and connection.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="flex items-center justify-center min-h-screen bg-gray-100">
      <div className="px-8 py-6 mt-4 text-left bg-white shadow-lg rounded-lg w-full max-w-sm">
        <h3 className="text-2xl font-bold text-center">Workspace Sign In</h3>
        <form onSubmit={handleSubmit} className="mt-4">
          <div className="space-y-4">
            <div>
              <Label htmlFor="name">Wholesaler Name or Phone</Label>
              <Input
                type="text"
                id="name"
                placeholder="Name or phone"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>
            <div>
              <Label htmlFor="passcode">Passcode</Label>
              <Input
                type="password"
                id="passcode"
                placeholder="Passcode"
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                required
              />
            </div>
            {errorMessage && (
              <p className="text-sm text-red-600" role="alert">{errorMessage}</p>
            )}
            <Button type="submit" className="w-full" disabled={isSubmitting}>
              {isSubmitting ? 'Signing In...' : 'Sign In'}
            </Button>
          </div>
        </form>
      </div>
      <Dialog open={showOfflineDialog} onOpenChange={setShowOfflineDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>You are Offline</DialogTitle>
            <DialogDescription>
              <div className="flex items-center space-x-2">
                <WifiOffIcon className="text-red-500" />
                <span>Please check your internet connection and try again.</span>
              </div>
            </DialogDescription>
          </DialogHeader>
          <Button onClick={() => setShowOfflineDialog(false)}>Close</Button>
        </DialogContent>
      </Dialog>
    </div>
  );
}
