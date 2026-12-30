/**
 * Companies available for self-registration at this stage.
 * In production this metadata will come from the backend.
 */
export const COMPANIES = [
  {
    id: 'retail',
    name: 'Retail',
    initials: 'RTL',
    brandColor: '#0B3D91',
    tagline: 'Retail and distribution',
    logo: '/icons/icon.svg',
    description:
      'Retail and distribution workforce. Register to start using the Retail attendance system.',
  },
  {
    id: 'operations',
    name: 'Operations',
    initials: 'OPS',
    brandColor: '#1C6FE0',
    tagline: 'Operations and logistics',
    logo: '/icons/icon.svg',
    description:
      'Operations and logistics workforce. Register to start using the Operations attendance system.',
  },
]

export function getCompanyById(companyId) {
  return COMPANIES.find((company) => company.id === companyId) ?? null
}
