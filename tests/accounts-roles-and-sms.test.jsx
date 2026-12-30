import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cleanSmsApiKey,
  parseTxtConnectResponse,
  sendSmsDetailed,
} from '../supabase/functions/_shared/smsSender.ts'

const apiMock = vi.fn()
const submitMock = vi.fn()
const refreshMock = vi.fn()

vi.mock('../src/services/backend/client', () => ({
  api: (...args) => apiMock(...args),
  submit: (...args) => submitMock(...args),
  checkPassword: vi.fn(),
  supabase: {
    auth: {
      getUser: async () => ({ data: { user: null } }),
      updateUser: async () => ({ error: null }),
      signOut: async () => {},
    },
  },
}))

vi.mock('../src/services/backend/cache', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    refresh: (...args) => refreshMock(...args),
  }
})

import {
  addJobRole,
  createHrRole,
  deleteEmployeeAccount,
  deleteHrRole,
  deleteHrUser,
  deleteJobRole,
  enrolUrl,
  fetchPublicJobRoles,
  hrSetupUrl,
  passwordResetUrl,
  publicAppOrigin,
  updateHrUserRole,
} from '../src/services/onboardingService'
import LinkResult from '../src/components/hr/LinkResult'
import EmployeeDetailsModal from '../src/components/hr/EmployeeDetailsModal'
import HrUsersSection from '../src/components/settings/HrUsersSection'
import { MonitoringSection } from '../src/components/settings/SettingsSections'

describe('TxtConnect 999 handling & Sender ID clamping', () => {
  it('translates TxtConnect status_code 999 into actionable guidance', () => {
    const parsed = parseTxtConnectResponse(200, true, {
      data: {
        in_error: true,
        status: 'error',
        status_code: '999',
        message: 'Action Unsuccessful',
      },
    })
    expect(parsed.ok).toBe(false)
    expect(parsed.provider).toBe('txtconnect')
    expect(parsed.reason).toContain('999')
    expect(parsed.reason).toContain('Send on WhatsApp')

    const nullSlug = parseTxtConnectResponse(500, false, {
      data: {
        status_code: '999',
        message: 'Action Unsuccessful',
        in_error: true,
        reason: 'Attempt to read property "user_slug" on null',
      },
    })
    expect(nullSlug.ok).toBe(false)
    expect(nullSlug.reason).toContain('rejected the configured API key')

    const lowCredit = parseTxtConnectResponse(500, false, {
      data: {
        status_code: '999',
        message: 'Action Unsuccessful',
        in_error: true,
        reason: 'Insufficient SMS credit balance',
      },
    })
    expect(lowCredit.ok).toBe(false)
    expect(lowCredit.reason).toContain('Insufficient SMS credit balance (999)')

    expect(cleanSmsApiKey('  "Bearer abc-123"  ')).toBe('abc-123')
  })

  it('sanitizes and clamps TXTCONNECT_SENDER_ID to 11 GSM alphanumeric characters', async () => {
    let sentBody = null
    const fetchImpl = async (_url, init) => {
      sentBody = JSON.parse(init.body)
      return new Response(JSON.stringify({ status: 'success', status_code: '000', messageId: 'msg-1' }), {
        status: 200,
      })
    }
    const result = await sendSmsDetailed('0540309637', 'Complete setup', {
      env: {
        SMS_PROVIDER: 'txtconnect',
        TXTCONNECT_API_KEY: 'test-key',
        TXTCONNECT_SENDER_ID: 'NexBridge_Workforce_Portal!',
      },
      fetchImpl,
    })
    expect(result.ok).toBe(true)
    expect(sentBody.from).toBe('NexBridgeWo')
    expect(sentBody.from.length).toBeLessThanOrEqual(11)
    expect(sentBody.to).toBe('233540309637')
  })
})

describe('publicAppOrigin & setup link URLs', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it('rewrites localhost browser origin to https://workrecords.online', () => {
    vi.stubGlobal('window', { location: { origin: 'http://localhost:5173' } })
    expect(publicAppOrigin()).toBe('https://workrecords.online')
    expect(enrolUrl('tok123')).toBe('https://workrecords.online/enroll/tok123')
    expect(hrSetupUrl('inv456')).toBe('https://workrecords.online/hr/setup/inv456')
    expect(passwordResetUrl('rst789')).toBe('https://workrecords.online/hr/reset/rst789')
  })

  it('rewrites explicit localhost preferredOrigin to https://workrecords.online', () => {
    vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:5173' } })
    expect(enrolUrl('tok123', 'http://localhost:5173/')).toBe('https://workrecords.online/enroll/tok123')
  })

  it('uses server-provided public appUrl when non-localhost', () => {
    vi.stubGlobal('window', { location: { origin: 'http://localhost:5173' } })
    expect(enrolUrl('tok123', 'https://portal.example.org/')).toBe('https://portal.example.org/enroll/tok123')
  })
})

describe('LinkResult WhatsApp & public link UI', () => {
  it('renders public URL, Copy link button, and formatted Ghana WhatsApp deep link', () => {
    const html = renderToStaticMarkup(
      createElement(LinkResult, {
        url: 'https://workrecords.online/enroll/8HXsBfoZwXhSsxlR2',
        expiresAt: '2026-11-23T13:26:00Z',
        sms: 'failed',
        smsReason: 'TxtConnect gateway returned 999 (check SMS credit balance or Sender ID approval) — use Copy link or Send on WhatsApp below.',
        phone: '0540309637',
      }),
    )
    expect(html).toContain('https://workrecords.online/enroll/8HXsBfoZwXhSsxlR2')
    expect(html).not.toContain('localhost:5173')
    expect(html).toContain('Copy link')
    expect(html).toContain('Send on WhatsApp')
    expect(html).toContain('https://wa.me/233540309637?text=')
  })
})

describe('EmployeeDetailsModal account deletion UI', () => {
  it('renders Delete employee account action alongside Deactivate employee', () => {
    const html = renderToStaticMarkup(
      createElement(EmployeeDetailsModal, {
        employee: {
          staffId: 'OPS-0004',
          fullName: 'Brain Amponsah',
          phone: '0540309637',
          status: 'ACTIVE',
          joinedOn: '2026-11-01',
          emergencyContactName: 'Ama',
          emergencyContactPhone: '0241234567',
        },
        onClose: () => {},
        onSaved: () => {},
        onDeleted: () => {},
      }),
    )
    expect(html).toContain('Brain Amponsah')
    expect(html).toContain('OPS-0004')
    expect(html).toContain('Deactivate employee')
    expect(html).toContain('Delete employee account')
  })
})

describe('HrUsersSection roles & accounts management UI', () => {
  it('renders HR portal roles, System role protection, and Employee job roles controls', () => {
    const html = renderToStaticMarkup(
      createElement(HrUsersSection, {
        user: {
          id: 'hr-1',
          role: 'HR Manager',
          roleId: 'hr-manager',
          status: 'active',
          grants: { settings: ['view', 'edit', 'manage'] },
        },
      }),
    )
    expect(html).toContain('HR users &amp; roles')
    expect(html).toContain('HR portal roles')
    expect(html).toContain('Add HR role')
    expect(html).toContain('System role')
    expect(html).toContain('Employee job roles')
    expect(html).toContain('Add job role')

    const monHtml = renderToStaticMarkup(
      createElement(MonitoringSection, {
        user: {
          id: 'hr-1',
          role: 'HR Manager',
          roleId: 'hr-manager',
          status: 'active',
          companyIds: ['retail'],
          grants: { settings: ['view', 'edit', 'manage'] },
        },
      }),
    )
    expect(monHtml).toContain('SMS Gateway Configuration &amp; Live Test')
    expect(monHtml).toContain('Save SMS gateway')
    expect(monHtml).toContain('Send Test SMS')
  })
})

describe('HR account, employee, and role management service methods', () => {
  beforeEach(() => {
    apiMock.mockReset()
    submitMock.mockReset()
    refreshMock.mockReset()
  })

  it('calls DELETE /hr/employees/:staffId and refreshes operational caches', async () => {
    submitMock.mockResolvedValueOnce({ ok: true, staffId: 'OPS-0004' })
    const res = await deleteEmployeeAccount('OPS-0004')
    expect(res).toEqual({ ok: true, staffId: 'OPS-0004' })
    expect(submitMock).toHaveBeenCalledWith('/hr/employees/OPS-0004', { method: 'DELETE' })
    expect(refreshMock).toHaveBeenCalledWith(
      'employees',
      'employee_shops',
      'employee_shop_changes',
      'shop_assignments',
      'attendance_events',
      'attendance_corrections',
      'leave_records',
      'verification_events',
      'audit_events',
    )
  })

  it('calls DELETE /hr/users/:id and PATCH /hr/users/:id/role', async () => {
    submitMock.mockResolvedValueOnce({ ok: true })
    await deleteHrUser('usr-2')
    expect(submitMock).toHaveBeenCalledWith('/hr/users/usr-2', { method: 'DELETE' })
    expect(refreshMock).toHaveBeenCalledWith('hr_users', 'audit_events')

    submitMock.mockResolvedValueOnce({ ok: true, roleLabel: 'HR Coordinator' })
    await updateHrUserRole('usr-3', 'hr-coordinator')
    expect(submitMock).toHaveBeenCalledWith('/hr/users/usr-3/role', {
      method: 'PATCH',
      body: { roleId: 'hr-coordinator' },
    })
  })

  it('creates and deletes HR portal roles and employee job roles', async () => {
    submitMock.mockResolvedValueOnce({ ok: true, role: { id: 'payroll-lead', label: 'Payroll Lead' } })
    await createHrRole({ label: 'Payroll Lead', description: 'Monthly payroll' })
    expect(submitMock).toHaveBeenCalledWith('/hr/roles', {
      method: 'POST',
      body: { label: 'Payroll Lead', description: 'Monthly payroll' },
    })

    submitMock.mockResolvedValueOnce({ ok: true })
    await deleteHrRole('payroll-lead')
    expect(submitMock).toHaveBeenCalledWith('/hr/roles/payroll-lead', { method: 'DELETE' })

    submitMock.mockResolvedValueOnce({ ok: true, jobRoles: ['Cashier', 'Merchandiser'] })
    await addJobRole('Merchandiser')
    expect(submitMock).toHaveBeenCalledWith('/hr/job-roles', {
      method: 'POST',
      body: { title: 'Merchandiser' },
    })

    submitMock.mockResolvedValueOnce({ ok: true, jobRoles: ['Cashier'] })
    await deleteJobRole('Merchandiser')
    expect(submitMock).toHaveBeenCalledWith('/hr/job-roles?title=Merchandiser', { method: 'DELETE' })

    apiMock.mockResolvedValueOnce({ jobRoles: ['Cashier', 'Promoters'] })
    const pub = await fetchPublicJobRoles()
    expect(apiMock).toHaveBeenCalledWith('/public/job-roles')
    expect(pub).toEqual({ jobRoles: ['Cashier', 'Promoters'] })
  })
})
