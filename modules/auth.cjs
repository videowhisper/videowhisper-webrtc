'use strict';
const { validateClaims } = require('./conference.cjs');

function createAuthentication({ getAccounts, getAccountsByName, staticToken, callback, usage = () => ({}), record = () => {}, onAccess = () => {}, canAdmit = () => true, resolveAccount = async () => null, accountState = a => ({state:a.properties?.suspended ? 'paused' : 'legacy'}), domainAllowed = () => true }) {
  const admitted = new Map();
  const count = (account, namespace) => [...admitted.values()].filter(s => s.account === account && (!namespace || s.nsp?.name === namespace)).length;
  const authenticate = async (socket, next) => {
    const auth = socket.handshake.auth || {}, conference = socket.nsp?.name === '/conference';
    let identified, attempted = false;
    let proved = false;
    const reject = (reason) => {
      if (identified) { if (!attempted) record(identified.name, 'attempts'); record(identified.name, 'rejects', 1, reason); }
      const error = new Error('ERROR: Authentication error');
      if (proved && ['paused','verification_required'].includes(accountState(identified).state)) {
        error.data = { code:'account_paused', accountURL:'https://consult.videowhisper.com/my-accounts/' };
        error.message = 'Account paused. Review your account at https://consult.videowhisper.com/my-accounts/';
      }
      return next(error);
    };
    try {
      const { token, account, user, pin } = auth;
      if (token && (typeof token !== 'string' || token.length > 512 || !/^[a-zA-Z0-9_.-]+$/.test(token))) return reject('account_unavailable');
      if (account && (typeof account !== 'string' || account.length > 255 || !/^[a-zA-Z0-9_.-]+$/.test(account))) return reject('account_unavailable');
      if (!conference && staticToken && token === staticToken) identified = { name: '_static', token, properties: {}, plan: {} };
      else if (account && user && pin) {
        const named = getAccountsByName();
        identified = Object.hasOwn(named, account) ? named[account] : await resolveAccount('name', account);
        if (!identified) return reject('account_unavailable');
        record(identified.name, 'attempts'); attempted = true;
        if (typeof user !== 'string' || user.length > 255 || typeof pin !== 'string' || pin.length > 8192) return reject('callback_denied');
        if (!identified.properties?.loginURL) return reject('missing_callback');
        let result;
        try { result = await callback(account, user, pin, identified.properties.loginURL, identified.token || ''); }
        catch (error) {
          return reject(error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT' ? 'callback_timeout' : error.response ? (error.response.status === 403 ? 'callback_denied' : 'callback_error') : 'callback_network');
        }
        if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.login !== 'boolean') return reject('callback_error');
        if (!result.login) return reject('callback_denied');
        proved = true;
        if (!domainAllowed(identified, result.site)) return reject('domain_denied');
        if (!['legacy','plan_changed','active','warning'].includes(accountState(identified).state)) return reject('suspended');
        if (conference) {
          if (!validateClaims(result.conference) || !/^[A-Za-z0-9_-]{1,96}$/.test(user)) return reject('invalid_claims');
          socket.conference = result.conference;
        }
        socket.user = user; socket.callbackSite = result.site;
        // Account refresh may suspend/remove/change credentials while the callback is in flight.
        const refreshed = getAccountsByName()[account];
        if (!refreshed || refreshed.token !== identified.token) return reject('account_unavailable');
        identified = refreshed;
        if (!domainAllowed(identified, result.site)) return reject('domain_denied');
      } else {
        if (conference) return reject('invalid_claims');
        const accounts = getAccounts();
        identified = Object.hasOwn(accounts, token) ? accounts[token] : await resolveAccount('token', token);
        if (!identified) return reject('account_unavailable');
        if (identified.lifecycle?.policy?.require_domain && accountState(identified).enforced) { proved = true; return reject('domain_proof_required'); }
      }
      proved = true;
      if (!['legacy','plan_changed','active','warning'].includes(accountState(identified).state)) return reject('suspended');
      if (!attempted) { record(identified.name, 'attempts'); attempted = true; }
      if (identified.properties?.suspended) return reject('suspended');
      const plan = identified.plan || {}, live = usage(identified.name);
      // Count sockets/reservations, including accepted middleware awaiting connection, not stale media snapshots.
      if ((Number(plan.connections || plan.conections) > 0) && count(identified.name) >= Number(plan.connections || plan.conections)) return reject('connection_limit');
      if (Number(plan.totalBitrate) > 0 && (Number(live.bitrate) || 0) + (Number(live.audioBitrate) || 0) >= Number(plan.totalBitrate)) return reject('bitrate_limit');
      if (!canAdmit() || socket.conn?.readyState === 'closed') return next(new Error('ERROR: Authentication error'));
      socket.account = identified.name; socket.token = identified.token;
      admitted.set(socket.id, socket);
      let accepted = false;
      const release = () => {
        if (!admitted.delete(socket.id)) return;
        if (accepted) record(socket.account, 'disconnects');
      };
      socket.conn?.once('close', release);
      socket.once('disconnect', release);
      socket.once('error', () => { if (!socket.connected) release(); });
      // Middleware success is reserved now; count accepted only on actual namespace connection.
      socket.markAccepted = () => { if (!accepted) { accepted = true; record(socket.account, 'connects'); onAccess(identified.token); } };
      next();
    } catch { return reject('callback_error'); }
  };
  return { authenticate, count, admitted };
}
module.exports = { createAuthentication };
