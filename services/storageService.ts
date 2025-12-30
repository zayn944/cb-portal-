
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { SavedReport, DisputeRecord, CloudConfig, EmailConfig } from '../types';

const STORAGE_KEY = 'dispute_delta_history_v1';
const CLOUD_CONFIG_KEY = 'dispute_delta_cloud_config';
const EMAIL_CONFIG_KEY = 'dispute_delta_email_config';

// Safety declaration
declare const process: any;

const generateId = () => {
  return Date.now().toString(36) + Math.random().toString(36).substr(2);
};

// --- EMAIL CONFIG ---

export const getEmailConfig = (): EmailConfig => {
  try {
    const raw = localStorage.getItem(EMAIL_CONFIG_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {}
  return { serviceId: '', templateId: '', publicKey: '', enabled: false };
};

export const saveEmailConfig = (config: EmailConfig) => {
  localStorage.setItem(EMAIL_CONFIG_KEY, JSON.stringify(config));
};

// --- CLIENT MANAGEMENT ---

let supabaseInstance: SupabaseClient | null = null;
let currentConfigKey = '';

export const getCloudConfig = (): CloudConfig | null => {
  try {
    const raw = localStorage.getItem(CLOUD_CONFIG_KEY);
    if (raw) {
      const config = JSON.parse(raw);
      if (config && config.enabled && config.url && config.key) return config;
    }
  } catch (e) {}
  return null;
};

const getSupabaseClient = (forceRefresh: boolean = false): SupabaseClient | null => {
  const config = getCloudConfig();
  if (!config || !config.enabled) return null;

  const configKey = `${config.url}|${config.key}`;
  if (forceRefresh || !supabaseInstance || currentConfigKey !== configKey) {
    try {
      supabaseInstance = createClient(config.url.trim(), config.key.trim());
      currentConfigKey = configKey;
    } catch (e) {
      console.error("Supabase Setup Error:", e);
      return null;
    }
  }
  return supabaseInstance;
};

/**
 * Robust subscription to database changes.
 * This ensures that when one portal saves data, all other portals receive a broadcast.
 */
export const subscribeToChanges = (callback: () => void) => {
  const client = getSupabaseClient();
  const config = getCloudConfig();
  if (!client || !config) return null;

  try {
    const channel = client
      .channel('portal-sync-channel')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: config.tableName },
        (payload) => {
          console.log("Portal Sync: Remote update detected via Supabase Realtime.", payload);
          callback();
        }
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          console.log("Portal Sync: Successfully listening for cloud changes.");
        }
      });

    return () => {
      client.removeChannel(channel);
    };
  } catch (e) {
    console.error("Realtime Subscription Error:", e);
    return null;
  }
};

export const testConnection = async (): Promise<{ success: boolean; message: string }> => {
  const config = getCloudConfig();
  if (!config) return { success: false, message: "No database settings found." };
  const client = getSupabaseClient(true);
  if (!client) return { success: false, message: "Client initialization failed." };

  try {
    const { error } = await client.from(config.tableName).select('id').limit(1);
    if (error) return { success: false, message: `Database Error: ${error.message}` };
    return { success: true, message: "Connected successfully" };
  } catch (e: any) {
    return { success: false, message: e.message || "Network Error" };
  }
};

export const saveCloudConfig = (config: CloudConfig) => {
  localStorage.setItem(CLOUD_CONFIG_KEY, JSON.stringify(config));
  supabaseInstance = null; 
  window.dispatchEvent(new Event('storage'));
};

export const clearCloudConfig = () => {
  localStorage.removeItem(CLOUD_CONFIG_KEY);
  supabaseInstance = null;
  window.dispatchEvent(new Event('storage'));
};

export const saveReport = async (
  name: string,
  baseFileName: string,
  newFileName: string,
  anomalies: DisputeRecord[],
  aiAnalysis: string | null
): Promise<SavedReport | null> => {
  
  const totalValue = anomalies.reduce((acc, curr) => {
    const val = Number(String(curr.transactionAmount).replace(/[^0-9.-]+/g, ""));
    return acc + (isNaN(val) ? 0 : val);
  }, 0);

  const newReport: SavedReport = {
    id: generateId(),
    timestamp: Date.now(),
    name: name || `Import ${new Date().toLocaleDateString()}`,
    baseFileName,
    newFileName,
    anomalies: anomalies, 
    aiAnalysis: aiAnalysis, 
    summaryStats: { count: anomalies.length, totalValue },
    isDeleted: false
  };

  const client = getSupabaseClient();
  const config = getCloudConfig();

  // Primary: Save to Cloud
  if (client && config) {
    try {
      await client.from(config.tableName).upsert({ 
        id: newReport.id, 
        doc: newReport, 
        created_at: newReport.timestamp 
      });
    } catch (e) {
      console.error("Cloud Upsert Failed:", e);
    }
  }

  // Secondary: Backup to LocalStorage
  const raw = localStorage.getItem(STORAGE_KEY);
  const existing = raw ? JSON.parse(raw) : [];
  localStorage.setItem(STORAGE_KEY, JSON.stringify([newReport, ...existing].slice(0, 100)));
  return newReport;
};

export const getSavedReports = async (includeDeleted: boolean = true): Promise<SavedReport[]> => {
  const client = getSupabaseClient();
  const config = getCloudConfig();
  
  let reports: SavedReport[] = [];

  // Always attempt to fetch from Supabase first for multi-portal consistency
  if (client && config) {
    try {
      const { data, error } = await client
        .from(config.tableName)
        .select('doc')
        .order('created_at', { ascending: false });
      
      if (!error && data) {
        reports = data.map((r: any) => r.doc as SavedReport);
        // Sync local storage so it has the latest from cloud
        localStorage.setItem(STORAGE_KEY, JSON.stringify(reports.slice(0, 100)));
      } else if (error) {
        console.warn("Cloud Fetch Error, falling back to local:", error.message);
      }
    } catch (e) {
      console.error("Cloud Connection Failed:", e);
    }
  }

  // If cloud returned nothing or failed, use local storage as fallback
  if (reports.length === 0) {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      try {
        reports = JSON.parse(raw) as SavedReport[];
      } catch (e) {
        reports = [];
      }
    }
  }

  return includeDeleted ? reports : reports.filter(r => !r.isDeleted);
};

export const deleteReport = async (id: string, permanent: boolean = false): Promise<void> => {
  const client = getSupabaseClient();
  const config = getCloudConfig();
  
  if (permanent) {
    if (client && config) await client.from(config.tableName).delete().eq('id', id);
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const reports = JSON.parse(raw);
      const filtered = reports.filter((r: any) => r.id !== id);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(filtered));
    }
  } else {
    const reports = await getSavedReports(true);
    const report = reports.find(r => r.id === id);
    if (report) {
      report.isDeleted = true;
      if (client && config) {
        await client.from(config.tableName).update({ doc: report }).eq('id', id);
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(reports));
    }
  }
};

export const restoreReport = async (id: string): Promise<void> => {
  const reports = await getSavedReports(true);
  const report = reports.find(r => r.id === id);
  if (report) {
    report.isDeleted = false;
    const client = getSupabaseClient();
    const config = getCloudConfig();
    if (client && config) {
      await client.from(config.tableName).update({ doc: report }).eq('id', id);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(reports));
  }
};

export const renameReport = async (id: string, newName: string): Promise<void> => {
  const reports = await getSavedReports(true);
  const report = reports.find(r => r.id === id);
  if (report) {
    report.name = newName;
    const client = getSupabaseClient();
    const config = getCloudConfig();
    if (client && config) {
      await client.from(config.tableName).update({ doc: report }).eq('id', id);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(reports));
  }
};

export const clearAllReports = async (): Promise<void> => {
  const client = getSupabaseClient();
  const config = getCloudConfig();
  localStorage.removeItem(STORAGE_KEY);
  if (client && config) {
    try { await client.from(config.tableName).delete().neq('id', '---'); } catch (e) {}
  }
};

export const restoreBackup = async (): Promise<SavedReport[]> => {
  const backup = localStorage.getItem('dispute_delta_history_backup_v1');
  if (backup) {
    localStorage.setItem(STORAGE_KEY, backup);
    return JSON.parse(backup);
  }
  return [];
};

export const checkBackupExists = (): boolean => !!localStorage.getItem('dispute_delta_history_backup_v1');

export const mergeExternalHistory = (jsonStr: string): SavedReport[] => {
  try {
    const imported = JSON.parse(jsonStr);
    const raw = localStorage.getItem(STORAGE_KEY);
    const current = raw ? JSON.parse(raw) : [];
    const merged = [...current, ...imported].sort((a: any, b: any) => b.timestamp - a.timestamp);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(merged.slice(0, 100)));
    return merged;
  } catch (e) {
    return [];
  }
};
