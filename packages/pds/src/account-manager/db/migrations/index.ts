import * as mig001 from './001-init.js'
import * as mig002 from './002-account-deactivation.js'
import * as mig003 from './003-privileged-app-passwords.js'
import * as mig004 from './004-oauth.js'
import * as mig005 from './005-oauth-account-management.js'
import * as mig006 from './006-oauth-permission-sets.js'
import * as mig007 from './007-lexicon-failures-index.js'
import * as mig008 from './008-account-email-auth-factor.js'
import * as mig009 from './009-spaces-migration.js'
import * as mig010 from './010-spaces.js'
import * as mig011 from './011-wallet-challenge.js'
import * as mig012 from './012-krao-referral-outbox.js'
import * as mig013 from './013-krao-takedown-outbox.js'
import * as mig014 from './014-krao-outbox-failed.js'
import * as mig015 from './015-krao-outbox-kind.js'

export default {
  '001': mig001,
  '002': mig002,
  '003': mig003,
  '004': mig004,
  '005': mig005,
  '006': mig006,
  '007': mig007,
  '008': mig008,
  '009': mig009,
  '010': mig010,
  // Krao migrations run after upstream's
  '011': mig011,
  '012': mig012,
  '013': mig013,
  '014': mig014,
  '015': mig015,
}
