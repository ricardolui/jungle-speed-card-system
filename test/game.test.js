import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game, PHASE, EVENT_TYPE } from '../src/game.js';

// Stable name factory for predictable assertions.
const fixedNames = () => {
  let i = 0;
  const list = ['Abelha', 'Búfalo', 'Canguru', 'Dromedário', 'Esquilo'];
  return () => {
    const name = list[i % list.length];
    i += 1;
    return { name, emoji: '🪵', seq: i, label: `${name} #${i}` };
  };
};

function freshGame(opts = {}) {
  return new Game({ initialCards: 15, metronomeIntervalMs: 3000, nameFactory: fixedNames(), ...opts });
}

test('join: registers player, issues identity, and is idempotent per id', () => {
  const g = freshGame();
  
  const p1 = g.join('player-1');
  assert.equal(p1.name, 'Abelha');
  assert.equal(p1.seq, 1);
  assert.equal(g.players.size, 1);

  // Re-join: should return identical identity and not increase player size
  const p1Again = g.join('player-1');
  assert.equal(p1Again.name, 'Abelha');
  assert.equal(p1Again.seq, 1);
  assert.equal(g.players.size, 1);

  const p2 = g.join('player-2');
  assert.equal(p2.name, 'Búfalo');
  assert.equal(p2.seq, 2);
  assert.equal(g.players.size, 2);
});

test('rename: renames existing player and sanitizes appropriately', () => {
  const g = freshGame();
  g.join('p1');

  const renamed = g.rename('p1', '   Gato Guerreiro   ');
  assert.equal(renamed.name, 'Gato Guerreiro');

  // Attempting to rename non-existent player should return null
  const ghost = g.rename('ghost', 'Ghost');
  assert.equal(ghost, null);
});

test('setup & reset: initializes values and returns to lobby state', () => {
  const g = freshGame();
  g.join('p1');
  g.join('p2');

  const now = 1000;
  const state = g.setup({ initialCards: 10, metronomeIntervalMs: 4000, now });

  assert.equal(g.phase, PHASE.RUNNING);
  assert.equal(g.initialCards, 10);
  assert.equal(g.metronomeIntervalMs, 4000);
  assert.equal(g.players.get('p1').cards, 10);
  assert.equal(g.players.get('p2').cards, 10);
  assert.equal(g.players.get('p1').active, true); // First player is active
  assert.equal(g.players.get('p2').active, false);

  // Reset to lobby
  g.reset({ now: 2000 });
  assert.equal(g.phase, PHASE.LOBBY);
  assert.equal(g.players.get('p1').active, false);
  assert.equal(g.players.get('p1').cards, 10);
  assert.equal(g.players.get('p1').discardPile, 0);
  assert.equal(g.totemCenterPile, 0);
});

test('flipCard: decrements deck, increments discard, and rotates turn', () => {
  const g = freshGame();
  g.join('p1');
  g.join('p2');
  g.join('p3');

  g.setup({ initialCards: 10, now: 1000 });

  // Turn 1: p1 flips
  g.flipCard(1500);
  assert.equal(g.players.get('p1').cards, 9);
  assert.equal(g.players.get('p1').discardPile, 1);
  assert.equal(g.players.get('p1').active, false);
  assert.equal(g.players.get('p2').active, true); // Turned to p2

  // Turn 2: p2 flips
  g.flipCard(2000);
  assert.equal(g.players.get('p2').cards, 9);
  assert.equal(g.players.get('p2').discardPile, 1);
  assert.equal(g.players.get('p3').active, true); // Turned to p3
});

test('resolveDuel: winner clears discard; loser absorbs winner, loser and totem piles', () => {
  const g = freshGame();
  g.join('p1'); // Abelha
  g.join('p2'); // Búfalo

  g.setup({ initialCards: 10, now: 1000 });

  // Accumulate some discard piles
  g.players.get('p1').discardPile = 3;
  g.players.get('p1').cards = 7;
  g.players.get('p2').discardPile = 4;
  g.players.get('p2').cards = 6;
  g.totemCenterPile = 2;

  // p1 wins duel against p2
  g.resolveDuel('p1', 'p2', 2000);

  // Winner (p1) clears discard pile
  assert.equal(g.players.get('p1').discardPile, 0);
  assert.equal(g.players.get('p1').cards, 7); // cards unchanged

  // Loser (p2) clears discard and absorbs: 3 + 4 + 2 = 9 cards
  assert.equal(g.players.get('p2').discardPile, 0);
  assert.equal(g.players.get('p2').cards, 6 + 9, 15);

  // Center totem is cleared
  assert.equal(g.totemCenterPile, 0);

  // Loser becomes active
  assert.equal(g.players.get('p2').active, true);
  assert.equal(g.players.get('p1').active, false);
});

test('resolveFoul: fouled player absorbs all players discard piles and totem center pile', () => {
  const g = freshGame();
  g.join('p1');
  g.join('p2');
  g.join('p3');

  g.setup({ initialCards: 10, now: 1000 });

  g.players.get('p1').discardPile = 2;
  g.players.get('p2').discardPile = 3;
  g.players.get('p3').discardPile = 4;
  g.totemCenterPile = 3;

  // p2 makes a foul (falsa pista)
  g.resolveFoul('p2', 2000);

  // Discard piles of all players + totem are cleared: 2 + 3 + 4 + 3 = 12 cards
  assert.equal(g.players.get('p1').discardPile, 0);
  assert.equal(g.players.get('p2').discardPile, 0);
  assert.equal(g.players.get('p3').discardPile, 0);
  assert.equal(g.totemCenterPile, 0);

  // Fouled player (p2) gets 12 cards
  assert.equal(g.players.get('p2').cards, 10 + 12, 22);

  // Fouled player becomes active
  assert.equal(g.players.get('p2').active, true);
});

test('resolveInsideArrows: winner discard pile moves to totem center pile', () => {
  const g = freshGame();
  g.join('p1');
  g.join('p2');

  g.setup({ initialCards: 10, now: 1000 });
  g.setEvent(EVENT_TYPE.FAST_GRAB, 1500);

  g.players.get('p1').discardPile = 4;

  // p1 wins Inside Arrows speed grab
  g.resolveInsideArrows('p1', 2000);

  assert.equal(g.players.get('p1').discardPile, 0);
  assert.equal(g.totemCenterPile, 4);
  assert.equal(g.activeEvent, null); // cleared event
  assert.equal(g.players.get('p1').active, true); // winner active
});

test('setEvent: color match and synchronized all flip card decrement', () => {
  const g = freshGame();
  g.join('p1');
  g.join('p2');

  g.setup({ initialCards: 10, now: 1000 });

  // Color Match event active
  g.setEvent(EVENT_TYPE.COLOR_MATCH, 1500);
  assert.equal(g.activeEvent, EVENT_TYPE.COLOR_MATCH);

  // Triggering ALL_FLIP should instantly decrement cards of all players and put in discard pile
  g.setEvent(EVENT_TYPE.ALL_FLIP, 2000);
  assert.equal(g.players.get('p1').cards, 9);
  assert.equal(g.players.get('p1').discardPile, 1);
  assert.equal(g.players.get('p2').cards, 9);
  assert.equal(g.players.get('p2').discardPile, 1);
  // ALL_FLIP is immediately processed, so activeEvent resets to null
  assert.equal(g.activeEvent, null);
});

test('adjustCards: referee manual overrides', () => {
  const g = freshGame();
  g.join('p1');

  g.setup({ initialCards: 10, now: 1000 });

  g.adjustCards('p1', 5, -2, 2000); // Cards +5, Discard -2
  assert.equal(g.players.get('p1').cards, 15);
  assert.equal(g.players.get('p1').discardPile, 0); // clamped to 0

  g.adjustCards('p1', -10, 3, 3000); // Cards -10, Discard +3
  assert.equal(g.players.get('p1').cards, 5);
  assert.equal(g.players.get('p1').discardPile, 3);
});

test('tick: drives automatic turn flips purely by time when metronome running', () => {
  const g = freshGame();
  g.join('p1');
  g.join('p2');

  g.setup({ initialCards: 10, metronomeIntervalMs: 3000, now: 1000 });
  g.setMetronome({ running: true, now: 1000 });

  assert.equal(g.players.get('p1').active, true);

  // Advance time by 2999ms: no flip yet
  g.tick(3999);
  assert.equal(g.players.get('p1').cards, 10);
  assert.equal(g.players.get('p1').active, true);

  // Advance time to 4000ms (+3000ms interval): flips p1 card and rotates to p2
  g.tick(4000);
  assert.equal(g.players.get('p1').cards, 9);
  assert.equal(g.players.get('p1').discardPile, 1);
  assert.equal(g.players.get('p1').active, false);
  assert.equal(g.players.get('p2').active, true);
});

test('victory check: game transitions to ENDED when cards and discardPile both reach 0', () => {
  const g = freshGame();
  g.join('p1');
  g.join('p2');

  g.setup({ initialCards: 2, now: 1000 });

  // Play until p1 has 0 cards in draw and discard
  g.players.get('p1').cards = 0;
  g.players.get('p1').discardPile = 0;

  // Execute an adjustment or check that triggers victory
  g.adjustCards('p1', 0, 0, 2000);

  assert.equal(g.phase, PHASE.ENDED);
  assert.equal(g.winner.id, 'p1');
  assert.equal(g.winner.name, 'Abelha');
});
