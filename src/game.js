import { makeNameFactory } from './names.js';

/** Game phases. */
export const PHASE = Object.freeze({
  LOBBY: 'lobby',
  RUNNING: 'running',
  ENDED: 'ended',
});

/** Event card types. */
export const EVENT_TYPE = Object.freeze({
  COLOR_MATCH: 'COLOR_MATCH',  // Flechas Coloridas
  FAST_GRAB: 'FAST_GRAB',      // Flechas para Dentro
  ALL_FLIP: 'ALL_FLIP',        // Flechas para Fora
});

export const DEFAULTS = Object.freeze({
  initialCards: 20,
  metronomeIntervalMs: 4000,
});

/**
 * Authoritative in-memory game state for Jungle Speed Companion.
 * Fully deterministic and pure with respect to time.
 */
export class Game {
  /**
   * @param {object} [opts]
   * @param {number} [opts.initialCards]
   * @param {number} [opts.metronomeIntervalMs]
   * @param {() => {name,emoji,seq,label}} [opts.nameFactory]
   */
  constructor(opts = {}) {
    this.initialCards = opts.initialCards ?? DEFAULTS.initialCards;
    this.metronomeIntervalMs = opts.metronomeIntervalMs ?? DEFAULTS.metronomeIntervalMs;
    this._nextName = opts.nameFactory ?? makeNameFactory();

    /** @type {Map<string, {id, name, emoji, seq, cards, discardPile, active}>} */
    this.players = new Map();
    this.phase = PHASE.LOBBY;
    this.roundId = 0;

    this.activePlayerId = null;
    this.lastFlipAt = null;
    this.isMetronomeRunning = false;
    this.activeEvent = null; // null or EVENT_TYPE
    this.totemCenterPile = 0; // cards inside/under the totem
    this.winner = null;

    /** @type {Array<{timestamp: number, text: string, type: string}>} */
    this.logs = [];
  }

  /**
   * Registers a new player and returns its identity.
   * @param {string} id stable client id
   */
  join(id) {
    if (this.players.has(id)) return this._identity(this.players.get(id));
    const ident = this._nextName();
    const player = {
      id,
      name: ident.name,
      emoji: ident.emoji,
      seq: ident.seq,
      cards: this.initialCards,
      discardPile: 0,
      active: false,
    };
    this.players.set(id, player);
    this._log(`Jogador ${player.name} #${player.seq} entrou no acampamento!`, 'join');
    return this._identity(player);
  }

  /**
   * Renames a player.
   */
  rename(id, name) {
    const player = this.players.get(id);
    if (!player) return null;
    const oldName = player.name;
    player.name = name.trim().slice(0, 20);
    this._log(`"${oldName}" alterou seu nome para "${player.name}"`, 'rename');
    return this._identity(player);
  }

  /** Checks if player exists. */
  has(id) {
    return this.players.has(id);
  }

  /**
   * Starts/resets a match with the specified configuration.
   */
  setup({ initialCards, metronomeIntervalMs, now } = {}) {
    this.initialCards = Number.isFinite(initialCards) && initialCards > 0 ? Math.floor(initialCards) : this.initialCards;
    this.metronomeIntervalMs = Number.isFinite(metronomeIntervalMs) && metronomeIntervalMs >= 1000 ? Math.floor(metronomeIntervalMs) : this.metronomeIntervalMs;
    
    this.phase = PHASE.RUNNING;
    this.roundId += 1;
    this.activeEvent = null;
    this.totemCenterPile = 0;
    this.winner = null;
    this.lastFlipAt = now;
    this.isMetronomeRunning = false;
    this.logs = [];

    // Reset players
    const sorted = [...this.players.values()].sort((a, b) => a.seq - b.seq);
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i];
      p.cards = this.initialCards;
      p.discardPile = 0;
      p.active = (i === 0); // first joined player starts
    }
    
    this.activePlayerId = sorted[0]?.id ?? null;

    this._log(`🔥 Partida Iniciada! Cada jogador recebeu ${this.initialCards} cartas.`, 'system');
    if (sorted[0]) {
      this._log(`👉 É a vez de ${sorted[0].name} iniciar a rodada!`, 'turn');
    }

    return this.publicState(now);
  }

  /**
   * Completely resets back to LOBBY.
   */
  reset({ now } = {}) {
    this.phase = PHASE.LOBBY;
    this.activePlayerId = null;
    this.lastFlipAt = null;
    this.isMetronomeRunning = false;
    this.activeEvent = null;
    this.totemCenterPile = 0;
    this.winner = null;
    this.logs = [];

    for (const p of this.players.values()) {
      p.cards = this.initialCards;
      p.discardPile = 0;
      p.active = false;
    }
    this._log('🔄 O jogo retornou ao Lobby.', 'system');
    return this.publicState(now ?? 0);
  }

  /**
   * Flips a card for the active player.
   */
  flipCard(now) {
    if (this.phase !== PHASE.RUNNING || !this.activePlayerId) return null;
    const player = this.players.get(this.activePlayerId);
    if (!player || player.cards <= 0) {
      // Find another active player
      this._rotateTurn(now);
      return this.publicState(now);
    }

    // Flip top card
    player.cards -= 1;
    player.discardPile += 1;
    this.lastFlipAt = now;

    this._log(`🎴 ${player.name} virou uma carta! (Restam: ${player.cards})`, 'flip');

    // Move to next player
    this._rotateTurn(now);

    return this.publicState(now);
  }

  /**
   * Toggles or configures the metronome.
   */
  setMetronome({ running, intervalMs, now } = {}) {
    if (Number.isFinite(intervalMs) && intervalMs >= 1000) {
      this.metronomeIntervalMs = Math.floor(intervalMs);
    }
    if (running !== undefined) {
      this.isMetronomeRunning = !!running;
      this.lastFlipAt = now;
      this._log(this.isMetronomeRunning ? `⏱️ Metrônomo ATIVADO (${this.metronomeIntervalMs / 1000}s por turno)` : '⏱️ Metrônomo PAUSADO', 'system');
    }
    return this.publicState(now);
  }

  /**
   * Sets or clears an active event card.
   */
  setEvent(event, now) {
    if (event === EVENT_TYPE.ALL_FLIP) {
      // Trigger instant synchronized flip!
      this._triggerAllFlip(now);
      this.activeEvent = null;
    } else if (event && Object.values(EVENT_TYPE).includes(event)) {
      this.activeEvent = event;
      this._log(`✨ Carta Especial Ativa: ${this._getEventLabel(event)}!`, 'event');
    } else {
      this.activeEvent = null;
      this._log('✨ Mesa limpa: regras de duelo padrão restabelecidas.', 'event');
    }
    return this.publicState(now);
  }

  /**
   * Resolves a physical duel.
   */
  resolveDuel(winnerId, loserId, now) {
    if (this.phase !== PHASE.RUNNING) return null;
    const winner = this.players.get(winnerId);
    const loser = this.players.get(loserId);
    if (!winner || !loser) return null;

    const winnerPile = winner.discardPile;
    const loserPile = loser.discardPile;
    const totalTransferred = winnerPile + loserPile + this.totemCenterPile;

    // Loser absorbs everything
    loser.cards += totalTransferred;
    winner.discardPile = 0;
    loser.discardPile = 0;
    this.totemCenterPile = 0;

    this._log(`🏆 Duelo Resolvido: ${winner.name} venceu ${loser.name}!`, 'duel_win');
    this._log(`📥 ${loser.name} recolheu ${totalTransferred} cartas para o seu deck.`, 'duel_lose');

    // The loser of the duel starts flipping next!
    this._setActivePlayer(loserId, now);

    // Check win condition
    this._checkWinner(now);

    return this.publicState(now);
  }

  /**
   * Resolves a false grab (falsa pista).
   */
  resolveFoul(fouledId, now) {
    if (this.phase !== PHASE.RUNNING) return null;
    const player = this.players.get(fouledId);
    if (!player) return null;

    // Collect all discard piles of all players + totem pile
    let totalDiscardCards = 0;
    for (const p of this.players.values()) {
      totalDiscardCards += p.discardPile;
      p.discardPile = 0;
    }
    const totalPunisment = totalDiscardCards + this.totemCenterPile;
    this.totemCenterPile = 0;

    player.cards += totalPunisment;

    this._log(`⚠️ FALSA PISTA! ${player.name} agarrou o totem por engano!`, 'foul');
    this._log(`📥 Punição: ${player.name} recebeu as cartas de descarte de TODOS (${totalPunisment} cartas).`, 'foul_punish');

    // The fouled player resumes the turn
    this._setActivePlayer(fouledId, now);

    return this.publicState(now);
  }

  /**
   * Resolves speed grab for Inside Arrows (Flechas para Dentro).
   */
  resolveInsideArrows(winnerId, now) {
    if (this.phase !== PHASE.RUNNING) return null;
    const winner = this.players.get(winnerId);
    if (!winner) return null;

    const cardsMoved = winner.discardPile;
    this.totemCenterPile += cardsMoved;
    winner.discardPile = 0;

    this._log(`🎯 Flechas para Dentro: ${winner.name} foi o mais rápido e colocou seu descarte (${cardsMoved} cartas) sob o totem!`, 'event_resolve');

    // Event is cleared
    this.activeEvent = null;

    // The winner resumes play
    this._setActivePlayer(winnerId, now);

    // Check win condition
    this._checkWinner(now);

    return this.publicState(now);
  }

  /**
   * Manually adjust card counts (for admin corrections).
   */
  adjustCards(playerId, deltaCards, deltaDiscard, now) {
    const p = this.players.get(playerId);
    if (!p) return null;
    p.cards = Math.max(0, p.cards + Number(deltaCards || 0));
    p.discardPile = Math.max(0, p.discardPile + Number(deltaDiscard || 0));
    this._log(`🔧 Admin ajustou cartas de ${p.name}: Deck=${p.cards}, Descarte=${p.discardPile}`, 'admin');
    
    this._checkWinner(now);
    return this.publicState(now);
  }

  /**
   * Standard tick loop to advance metronome.
   */
  tick(now) {
    if (this.phase === PHASE.RUNNING && this.isMetronomeRunning && this.activePlayerId) {
      if (this.lastFlipAt === null) {
        this.lastFlipAt = now;
      } else if (now >= this.lastFlipAt + this.metronomeIntervalMs) {
        this.flipCard(now);
      }
    }
    return this.publicState(now);
  }

  // --- Internals -----------------------------------------------------------

  _rotateTurn(now) {
    if (this.players.size === 0) return;
    const sorted = [...this.players.values()].sort((a, b) => a.seq - b.seq);
    const currentIndex = sorted.findIndex(p => p.id === this.activePlayerId);

    // Find next player who still has cards to draw
    let nextIndex = (currentIndex + 1) % sorted.length;
    let found = null;

    for (let i = 0; i < sorted.length; i++) {
      const idx = (nextIndex + i) % sorted.length;
      if (sorted[idx].cards > 0) {
        found = sorted[idx];
        break;
      }
    }

    if (found) {
      this._setActivePlayer(found.id, now);
    } else {
      // If NO players have any cards left in their draw piles, then everyone has finished flipping!
      // This is a rare edge case, but we should handle it.
      this._checkWinner(now);
    }
  }

  _setActivePlayer(id, now) {
    for (const p of this.players.values()) {
      p.active = (p.id === id);
    }
    this.activePlayerId = id;
    this.lastFlipAt = now;

    const activeP = this.players.get(id);
    if (activeP) {
      this._log(`👉 Vez de: ${activeP.name}`, 'turn');
    }
  }

  _triggerAllFlip(now) {
    let flippedCount = 0;
    for (const p of this.players.values()) {
      if (p.cards > 0) {
        p.cards -= 1;
        p.discardPile += 1;
        flippedCount++;
      }
    }
    this._log(`📢 FLECHAS PARA FORA! ${flippedCount} jogadores viraram uma carta ao mesmo tempo!`, 'event_trigger');
    this.lastFlipAt = now;
  }

  _checkWinner(now) {
    // In Jungle Speed, a player wins when they have BOTH cards === 0 AND discardPile === 0.
    // If multiple players reach this simultaneously, we check who got rid of discard pile first.
    // Here we check who has both at 0.
    const winners = [...this.players.values()].filter(p => p.cards === 0 && p.discardPile === 0);
    if (winners.length > 0) {
      // Crown the first winner (or split ties by sequence)
      winners.sort((a, b) => a.seq - b.seq);
      this.winner = {
        id: winners[0].id,
        name: winners[0].name,
        emoji: winners[0].emoji,
        seq: winners[0].seq,
      };
      this.phase = PHASE.ENDED;
      this.isMetronomeRunning = false;
      this._log(`🏆 VITÓRIA INCRÍVEL! ${winners[0].name} esvaziou todas as suas cartas e venceu o Jungle Speed!`, 'victory');
    }
  }

  _identity(p) {
    return { id: p.id, name: p.name, emoji: p.emoji, seq: p.seq, label: `${p.name} #${p.seq}` };
  }

  _log(text, type) {
    this.logs.unshift({ timestamp: Date.now(), text, type });
    if (this.logs.length > 30) this.logs.pop(); // keep last 30
  }

  _getEventLabel(event) {
    switch (event) {
      case EVENT_TYPE.COLOR_MATCH: return 'Flechas Coloridas (Duelos por Cores!)';
      case EVENT_TYPE.FAST_GRAB: return 'Flechas para Dentro (Corrida ao Totem!)';
      case EVENT_TYPE.ALL_FLIP: return 'Flechas para Fora (Todos Viram!)';
      default: return event;
    }
  }

  /** Player client-specific state */
  playerView(id, now) {
    const p = this.players.get(id);
    const base = {
      phase: this.phase,
      serverNow: now,
      roundId: this.roundId,
      totalPlayers: this.players.size,
      isMetronomeRunning: this.isMetronomeRunning,
      metronomeIntervalMs: this.metronomeIntervalMs,
      activeEvent: this.activeEvent,
      totemCenterPile: this.totemCenterPile,
      activePlayerId: this.activePlayerId,
      winner: this.winner,
      logs: this.logs.slice(0, 10),
    };
    if (!p) return { ...base, known: false };
    return {
      ...base,
      known: true,
      id: p.id,
      name: p.name,
      emoji: p.emoji,
      label: `${p.name} #${p.seq}`,
      cards: p.cards,
      discardPile: p.discardPile,
      active: p.active,
    };
  }

  /** Screen/Tablet central state */
  publicState(now) {
    const sortedPlayers = [...this.players.values()].sort((a, b) => {
      // Rank closest to victory: 0 cards total
      const totalA = a.cards + a.discardPile;
      const totalB = b.cards + b.discardPile;
      return totalA - totalB || a.seq - b.seq;
    });

    return {
      phase: this.phase,
      serverNow: now,
      roundId: this.roundId,
      totalPlayers: this.players.size,
      players: [...this.players.values()].sort((a, b) => a.seq - b.seq),
      leaderboard: sortedPlayers.map((p, i) => ({
        rank: i + 1,
        id: p.id,
        name: p.name,
        emoji: p.emoji,
        seq: p.seq,
        cards: p.cards,
        discardPile: p.discardPile,
        active: p.active,
      })),
      activePlayerId: this.activePlayerId,
      isMetronomeRunning: this.isMetronomeRunning,
      metronomeIntervalMs: this.metronomeIntervalMs,
      lastFlipAt: this.lastFlipAt,
      activeEvent: this.activeEvent,
      totemCenterPile: this.totemCenterPile,
      winner: this.winner,
      logs: this.logs,
    };
  }
}
