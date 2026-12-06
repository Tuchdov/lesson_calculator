import { COPY } from '../lib/copy.js'
import styles from './Sidebar.module.css'

// 20px line icons drawn in currentColor, so they follow the active colour.
const ICONS = {
  payments: <><rect x="2.5" y="5" width="15" height="10" rx="2" /><path d="M2.5 8.5h15M6 12h3" /></>,
  calculator: <><rect x="3" y="4" width="14" height="13" rx="2" /><path d="M3 8h14M7 2.5v3M13 2.5v3M7 11.5h2M11 11.5h2M7 14h2" /></>,
  'custom-prices': <><path d="M10.5 3H16a1 1 0 0 1 1 1v5.5L9.5 17 3 10.5 10.5 3Z" /><circle cx="13.5" cy="6.5" r="1" /></>,
  settings: <><circle cx="10" cy="10" r="2.5" /><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4" /></>,
}

const NAV_ITEMS = [
  { id: 'payments', label: COPY.nav.payments },
  { id: 'calculator', label: COPY.nav.calculator },
  { id: 'custom-prices', label: COPY.nav.customPrices },
  { id: 'settings', label: COPY.nav.settings },
]

/**
 * Navigation between Payments, Bill this month, Custom Prices and Settings,
 * with the signed-in account and sign-out. Payments carries a badge with the
 * number of billing notices waiting.
 * @param {object} props page, onNavigate, userEmail, onSignOut and attention.
 * @returns {import('react').ReactNode} The sidebar.
 */
export function Sidebar({ page, onNavigate, userEmail, onSignOut, attention = 0 }) {
  return (
    <nav className={styles.sidebar}>
      <div className={styles.brand}>
        <span className={styles.brandTitle}>Lesson Calc</span>
      </div>
      <ul className={styles.nav}>
        {NAV_ITEMS.map(item => {
          const badge = item.id === 'payments' && attention > 0
          return (
            <li key={item.id}>
              <button
                className={`${styles.navBtn} ${page === item.id ? styles.active : ''}`}
                onClick={() => onNavigate(item.id)}
                aria-current={page === item.id ? 'page' : undefined}
                aria-label={badge ? `${item.label}, ${COPY.nav.attention(attention)}` : undefined}
              >
                <svg className={styles.navIcon} viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  {ICONS[item.id]}
                </svg>
                {item.label}
                {badge && <span className={styles.badge} aria-hidden="true">{attention}</span>}
              </button>
            </li>
          )
        })}
      </ul>
      <div className={styles.footer}>
        {userEmail && <p className={styles.email}>{userEmail}</p>}
        <button className={styles.signOut} onClick={onSignOut}>Sign out</button>
      </div>
    </nav>
  )
}
