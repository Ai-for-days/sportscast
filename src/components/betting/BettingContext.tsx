import { createContext, useContext, useState, useEffect } from 'react';
import type { ReactNode } from 'react';
import { getBalancePoller } from '../../lib/balance-poller';

export interface Market {
  key: string;
  description: string;
  outcomes: Array<{
    type: 'A' | 'H' | 'O' | 'U';
    description: string;
    american?: string | null;
    handicap?: string | null;
  }>;
}

export interface GameWithOdds {
  id: string;
  description: string;
  startTime: number;
  startTimeISO: string;
  live: boolean;
  moneyline?: { away: number; home: number };
  spread?: { away: { point: number; price: number }; home: { point: number; price: number } };
  total?: { point: number; over: number; under: number };
  allMarkets?: Record<string, Market[]>;
  awayRotation?: number | null;
  homeRotation?: number | null;
  /** Score once the game has started (DBD 2026-11-21). */
  score?: { away: number | null; home: number | null; state: 'pre' | 'in' | 'post'; detail: string };
  /** Where an outdoor game is played (DBD 2026-12-03). `city`/`state` are
   *  empty at a neutral site we don't track, where only the name is known. */
  venue?: { name: string; city: string; state: string; neutralSite: boolean };
}

export interface BetLeg {
  gameId: string;
  gameDescription: string;
  oddsType: 'moneyline' | 'spread' | 'total' | 'prop';
  side?: 'away' | 'home' | 'over' | 'under';
  odds: number;
  line?: number;
  // For prop bets
  marketKey?: string;
  marketDescription?: string;
  outcomeId?: string;
  outcomeDescription?: string;
}

export interface BettingContextType {
  // Games & Sport
  selectedSport: string;
  setSelectedSport: (sport: string) => void;
  games: GameWithOdds[];
  gamesLoading: boolean;
  gamesError: string | null;
  /** True when the selected sport is listed but the odds feed carries no odds for it yet. */
  sportUnsupported: boolean;

  // Bet Slip
  betLegs: BetLeg[];
  addLeg: (leg: BetLeg) => void;
  removeLeg: (index: number) => void;
  clearSlip: () => void;

  // Stake & Calculation
  stake: string;
  setStake: (stake: string) => void;
  expectedPayout: number;

  // Balance
  balance: number | null;
  balanceLoading: boolean;

  // Betting
  placeBet: () => Promise<void>;
  loading: boolean;
  error: string | null;
  success: string | null;
  setError: (error: string | null) => void;
  setSuccess: (success: string | null) => void;
}

const BettingContext = createContext<BettingContextType | null>(null);

export function BettingSidebarProvider({ children, initialSport = 'football/nfl' }: { children: ReactNode; initialSport?: string }) {
  const [selectedSport, setSelectedSport] = useState(initialSport);
  const [games, setGames] = useState<GameWithOdds[]>([]);
  const [gamesLoading, setGamesLoading] = useState(false);
  const [gamesError, setGamesError] = useState<string | null>(null);
  const [sportUnsupported, setSportUnsupported] = useState(false);

  const [betLegs, setBetLegs] = useState<BetLeg[]>([]);
  const [stake, setStake] = useState('10');

  const [balance, setBalance] = useState<number | null>(null);
  const [balanceLoading, setBalanceLoading] = useState(false);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Balance from the page's one shared poller (60 s, paused while the tab is
  // hidden, refetched on return and after a bet; see balance-poller.ts). This
  // used to poll every 5 s on its own, beside the header's UserMenu doing the same.
  useEffect(() => {
    let lastSeq = 0;
    return getBalancePoller().subscribe((s) => {
      setBalanceLoading(s.loading);
      if (s.status === 'ok') setBalance(s.balanceDollars);
      if (s.seq !== lastSeq) {
        lastSeq = s.seq;
        if (s.status === 'unauthenticated') setError('Please log in to place bets');
      }
    });
  }, []);

  // Fetch games when sport changes
  useEffect(() => {
    const fetchGames = async () => {
      setGamesLoading(true);
      setGamesError(null);
      setSportUnsupported(false);
      try {
        const res = await fetch(`/api/sportsbook/games?sport=${encodeURIComponent(selectedSport)}`);
        if (res.ok) {
          const data = await res.json();
          setGames(data.games || []);
          setSportUnsupported(!!data.unsupported);
        } else {
          const data = await res.json();
          setGamesError(data.error || 'Failed to load games');
          setGames([]);
        }
      } catch (err: any) {
        console.error('Games fetch error:', err);
        setGamesError('Unable to connect to sportsbook');
        setGames([]);
      } finally {
        setGamesLoading(false);
      }
    };

    fetchGames();
  }, [selectedSport]);

  const addLeg = (leg: BetLeg) => {
    setBetLegs([...betLegs, leg]);
    setError(null);
  };

  const removeLeg = (index: number) => {
    setBetLegs(betLegs.filter((_, i) => i !== index));
  };

  const clearSlip = () => {
    setBetLegs([]);
    setStake('10');
    setError(null);
    setSuccess(null);
  };

  const calculateExpectedPayout = (): number => {
    if (betLegs.length === 0 || !stake) return 0;
    let decimal = 1.0;
    for (const leg of betLegs) {
      decimal *= leg.odds > 0 ? 1 + leg.odds / 100 : 1 + 100 / Math.abs(leg.odds);
    }
    return parseFloat((parseFloat(stake) * (decimal - 1)).toFixed(2));
  };

  const placeBet = async () => {
    if (betLegs.length === 0) {
      setError('Add at least one bet leg');
      return;
    }

    const stakeNum = parseFloat(stake);
    if (!stakeNum || stakeNum <= 0) {
      setError('Enter a valid stake');
      return;
    }

    setLoading(true);
    setError(null);
    setSuccess(null);

    try {
      const res = await fetch('/api/bets/place', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ legs: betLegs, stake: stakeNum }),
      });

      if (!res.ok) {
        const data = await res.json();
        setError(data.error || 'Failed to place bet');
        return;
      }

      const data = await res.json();
      setSuccess(`Bet placed! #${data.bet.id}`);
      setBalance(data.newBalance);
      // Every balance on the page (the header too) refetches right away.
      void getBalancePoller().refresh();
      clearSlip();

      setTimeout(() => setSuccess(null), 5000);
    } catch (err: any) {
      setError(err?.message || 'Error placing bet');
    } finally {
      setLoading(false);
    }
  };

  const value: BettingContextType = {
    selectedSport,
    setSelectedSport,
    games,
    gamesLoading,
    gamesError,
    sportUnsupported,
    betLegs,
    addLeg,
    removeLeg,
    clearSlip,
    stake,
    setStake,
    expectedPayout: calculateExpectedPayout(),
    balance,
    balanceLoading,
    placeBet,
    loading,
    error,
    success,
    setError,
    setSuccess,
  };

  return <BettingContext.Provider value={value}>{children}</BettingContext.Provider>;
}

export function useBetting(): BettingContextType {
  const context = useContext(BettingContext);
  if (!context) {
    throw new Error('useBetting must be used inside BettingSidebarProvider');
  }
  return context;
}
