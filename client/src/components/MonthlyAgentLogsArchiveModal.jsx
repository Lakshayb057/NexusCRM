import React, { useState } from 'react';
import api from '../utils/api';
import {
  Download,
  Trash2,
  Calendar,
  AlertTriangle,
  CheckCircle2,
  FileSpreadsheet,
  X,
  ShieldCheck,
  Loader2,
} from 'lucide-react';

const MonthlyAgentLogsArchiveModal = ({
  isOpen,
  onClose,
  pendingMonths = [],
  currentMonth,
  adminId = '',
  onArchived,
  allowCurrentMonthDownload = false,
}) => {
  const [busyMonth, setBusyMonth] = useState(null);
  const [busyAction, setBusyAction] = useState(''); // 'download' | 'archive'
  const [statusMessage, setStatusMessage] = useState(null); // { type: 'success' | 'error', text: string }

  if (!isOpen) return null;

  const triggerCsvDownload = async (month) => {
    const params = new URLSearchParams({ month });
    if (adminId && adminId !== 'all') params.append('adminId', adminId);

    const res = await api.get(`/agent-logs/monthly-report?${params.toString()}`, {
      responseType: 'blob',
    });

    const blob = new Blob([res.data], { type: 'text/csv;charset=utf-8;' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `agent-logs-report-${month}.csv`);
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);
  };

  const handleDownloadOnly = async (month) => {
    setBusyMonth(month);
    setBusyAction('download');
    setStatusMessage(null);
    try {
      await triggerCsvDownload(month);
      setStatusMessage({
        type: 'success',
        text: `Downloaded CSV report for ${month}.`,
      });
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err.response?.data?.error || `Failed to download CSV report for ${month}.`,
      });
    } finally {
      setBusyMonth(null);
      setBusyAction('');
    }
  };

  const handleDownloadAndClear = async (monthItem) => {
    setBusyMonth(monthItem.month);
    setBusyAction('archive');
    setStatusMessage(null);
    try {
      // 1. Download CSV report first
      await triggerCsvDownload(monthItem.month);

      // 2. Delete ONLY sign-in / sign-out records (agent_work_logs) for that past month
      const params = new URLSearchParams({ month: monthItem.month });
      if (adminId && adminId !== 'all') params.append('adminId', adminId);

      const delRes = await api.delete(`/agent-logs/archive-month?${params.toString()}`);
      const deletedCount = delRes.data?.deletedCount ?? 0;

      setStatusMessage({
        type: 'success',
        text: `Downloaded ${monthItem.label} report and cleared ${deletedCount} sign-in/sign-out log(s).`,
      });

      if (onArchived) {
        onArchived(monthItem.month, deletedCount);
      }
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err.response?.data?.error || `Failed to archive logs for ${monthItem.month}.`,
      });
    } finally {
      setBusyMonth(null);
      setBusyAction('');
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        background: 'rgba(15, 23, 42, 0.58)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
      onClick={onClose}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 640,
          background: '#ffffff',
          borderRadius: 18,
          boxShadow: '0 24px 60px rgba(15, 23, 42, 0.28)',
          border: '1px solid #e2e8f0',
          overflow: 'hidden',
          maxHeight: '90vh',
          display: 'flex',
          flexDirection: 'column',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          style={{
            padding: '18px 22px',
            background: 'linear-gradient(135deg, #0f172a 0%, #1e3a8a 100%)',
            color: '#ffffff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div
              style={{
                width: 40,
                height: 40,
                borderRadius: 12,
                background: 'rgba(255,255,255,0.14)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <FileSpreadsheet size={20} />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>
                Monthly Agent Logs Report &amp; Cleanup
              </h3>
              <p style={{ margin: '2px 0 0', fontSize: '0.78rem', color: 'rgba(255,255,255,0.78)' }}>
                Keep the Agent Logs Sheet to the current month ({currentMonth || 'Current Month'})
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Close modal"
            style={{
              background: 'rgba(255,255,255,0.12)',
              border: 'none',
              color: '#ffffff',
              width: 32,
              height: 32,
              borderRadius: 8,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div style={{ padding: '20px 22px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* Safety Notice */}
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 10,
              padding: '12px 14px',
              borderRadius: 12,
              background: '#eff6ff',
              border: '1px solid #bfdbfe',
              color: '#1e3a8a',
              fontSize: '0.82rem',
              lineHeight: 1.45,
            }}
          >
            <ShieldCheck size={18} style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <strong>Safe Cleanup:</strong> The CSV export includes agent login/logout times, break durations, daily call counts, and monthly leads. Clearing a past month deletes <strong>only</strong> the sign-in/sign-out session logs—all contacts, leads, appointments, callbacks, and call logs remain untouched.
            </div>
          </div>

          {statusMessage && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '10px 14px',
                borderRadius: 10,
                background: statusMessage.type === 'success' ? '#ecfdf5' : '#fef2f2',
                border: `1px solid ${statusMessage.type === 'success' ? '#a7f3d0' : '#fecaca'}`,
                color: statusMessage.type === 'success' ? '#065f46' : '#991b1b',
                fontSize: '0.82rem',
                fontWeight: 600,
              }}
            >
              {statusMessage.type === 'success' ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
              <span>{statusMessage.text}</span>
            </div>
          )}

          {/* Pending Past Months */}
          {pendingMonths.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Past Month Logs Ready to Download &amp; Clear
              </div>
              {pendingMonths.map((item) => {
                const isBusy = busyMonth === item.month;
                return (
                  <div
                    key={item.month}
                    style={{
                      padding: '14px 16px',
                      borderRadius: 12,
                      border: '1px solid #fed7aa',
                      background: '#fffbeb',
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                    }}
                  >
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, color: '#0f172a', fontSize: '0.95rem' }}>
                        <Calendar size={15} style={{ color: '#d97706' }} />
                        <span>{item.label}</span>
                        <span
                          style={{
                            fontSize: '0.72rem',
                            padding: '2px 8px',
                            borderRadius: 999,
                            background: '#fef3c7',
                            color: '#92400e',
                            fontWeight: 700,
                          }}
                        >
                          {item.logCount} session{item.logCount === 1 ? '' : 's'} · {item.agentCount} agent{item.agentCount === 1 ? '' : 's'}
                        </span>
                      </div>
                      <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: 4 }}>
                        Period: {item.startDate} to {item.endDate}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        onClick={() => handleDownloadOnly(item.month)}
                        disabled={Boolean(busyMonth)}
                        className="btn btn-outline"
                        style={{
                          fontSize: '0.78rem',
                          padding: '7px 12px',
                          borderRadius: 9,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          background: '#ffffff',
                        }}
                      >
                        {isBusy && busyAction === 'download' ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                        CSV Only
                      </button>
                      <button
                        onClick={() => handleDownloadAndClear(item)}
                        disabled={Boolean(busyMonth)}
                        className="btn btn-primary"
                        style={{
                          fontSize: '0.78rem',
                          padding: '7px 14px',
                          borderRadius: 9,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          background: '#dc2626',
                          borderColor: '#dc2626',
                          color: '#ffffff',
                        }}
                      >
                        {isBusy && busyAction === 'archive' ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                        Download CSV &amp; Delete Logs
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div
              style={{
                padding: '14px 16px',
                borderRadius: 12,
                border: '1px solid #d1fae5',
                background: '#ecfdf5',
                color: '#065f46',
                fontSize: '0.84rem',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <CheckCircle2 size={18} />
              <span>All past-month sign-in/sign-out logs are already cleared. Only current month logs are active.</span>
            </div>
          )}

          {/* Optional Current Month Download */}
          {allowCurrentMonthDownload && currentMonth && (
            <div
              style={{
                padding: '14px 16px',
                borderRadius: 12,
                border: '1px solid #e2e8f0',
                background: '#f8fafc',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div>
                <div style={{ fontWeight: 700, color: '#0f172a', fontSize: '0.9rem' }}>
                  Current Month Report ({currentMonth})
                </div>
                <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: 2 }}>
                  Download CSV anytime without deleting active month logs.
                </div>
              </div>
              <button
                onClick={() => handleDownloadOnly(currentMonth)}
                disabled={Boolean(busyMonth)}
                className="btn btn-outline"
                style={{
                  fontSize: '0.78rem',
                  padding: '8px 14px',
                  borderRadius: 9,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  background: '#ffffff',
                }}
              >
                {busyMonth === currentMonth && busyAction === 'download' ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                Download {currentMonth} CSV
              </button>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: '14px 22px',
            borderTop: '1px solid #e2e8f0',
            background: '#f8fafc',
            display: 'flex',
            justifyContent: 'flex-end',
          }}
        >
          <button
            onClick={onClose}
            className="btn btn-outline"
            style={{ fontSize: '0.82rem', padding: '8px 16px', borderRadius: 9 }}
          >
            {pendingMonths.length > 0 ? 'Remind Me Later' : 'Close'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default MonthlyAgentLogsArchiveModal;
