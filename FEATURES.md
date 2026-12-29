# GSPS Features Documentation

## Overview
GSPS is a comprehensive trading application built with Next.js, Supabase, and Alpaca/SnapTrade integrations. It provides real-time market scanning with structural analysis, pattern recognition, and automated trading capabilities.

## Core Features

### 1. Authentication & Authorization
- **Supabase Integration**: Secure user authentication with email/password
- **Public Keys Embedded**: Hardened auth form using public Supabase credentials
- **Session Management**: Server-side session handling with secure cookies
- **Auth Callback**: OAuth callback handling for social authentication support

### 2. Market Scanning & Analysis
- **Daily Market Scan**: Automated scan of market sectors and stocks
- **Structural Analysis Engine**:
  - Key price level calculations
  - Support line analysis
  - Cyclical turn window detection
- **Pattern Recognition**:
  - Trend classification
  - Support/resistance level identification
  - Reversal pattern matching algorithms
  - Support/resistance level analysis
- **Multi-Timeframe Support**: 1m, 5m, 15m, 1h, 2h, 4h, 1d, 1w, 1mo, 1y candles
  — one candle always covers exactly the interval its label names
- **Intraday Movement Scanner**: Confirmation of moves already underway, run on
  demand rather than on a schedule. Five modes — opening momentum, trend
  continuation, volatility expansion, unusual volume and reversal risk — sized
  against the symbol's own range and against a same-time-of-day volume baseline
  rather than fixed dollar thresholds
- **Explained Alerts**: Every alert names its reference price and the basis it
  was measured against, the data timestamp separately from the trigger time, an
  invalidation level, an inspectable confidence breakdown, a continuation plan
  and an opposite-direction pivot plan
- **Liquidity Floor**: Every scan applies the same tradeability floor before a
  symbol can become a setup — US equities need a price of at least $5 and 500k
  average daily shares, crypto needs $5M of average daily turnover. A symbol
  whose history can't be read fails it rather than passing silently
- **Per-Symbol Audit Trail**: Records what happened to every symbol that did
  *not* alert — evaluated and quiet, filtered on liquidity, suppressed by a
  cooldown, or skipped on a stale feed — so "why didn't this appear" has an
  answer with a timestamp on it

### 3. Live Market Data
- **Real-time Price Quotes**: Current bid/ask pricing via Alpaca
- **OHLC Bars**: Open, High, Low, Close data across timeframes
- **Batch Market Scanning**: Efficient scanning of multiple tickers
- **Watchlist Integration**: SPY, BTC, and customizable watchlists

### 4. Portfolio Management
- **Paper Trading**: Risk-free account for strategy testing
- **Real Account Trading**: Live trading with Alpaca or SnapTrade
- **Portfolio Back Office**: Account equity, cash, buying power, and day P/L
- **Five Position Sections**: Open, Pending, Rejected, Closed, and Canceled &
  Expired — each with its own count, empty state, and newest-first ordering.
  Closed and Canceled & Expired start collapsed; Pending and Rejected never do,
  because both hold things that may need acting on
- **Your Record**: Your closed paper and live trades read back in order, with
  your winning and losing runs, where the pause after three losses in a row
  fell, and a private note of your own on any trade. The note also appears in
  the daily journal workbook. It describes your own trading only
- **Broker Order Reconciliation**: Every load diffs the local order ledger
  against the broker's own order list and writes the broker's answer back, so
  Pending shows what is actually working rather than what was working when each
  order was submitted
- **Last-Synced Stamp & Refresh**: The order list says when it was last
  confirmed with the broker, and the refresh control performs a real server
  round trip. A failed sync is shown, not swallowed
- **Blended Open Positions**: Shares and every option contract on the same
  underlying tracked as separate legs under one ticker, with an aggregate
  market value / P&L header, refreshed every 10 seconds
- **Opened-At Timestamps**: Each leg shows when it was first opened, derived
  from the broker's fill history and preserved across partial fills and
  scale-ins. Reads `Unavailable — historical fill data missing` when the
  history is too short to answer rather than showing a date it cannot support
- **Asset-Aware Rows**: Shares and option contracts render separate tables with
  their own columns — an equity row never shows a Greek column. Option Greeks
  sit behind a `Show Greeks` toggle that starts closed
- **Real Options Chain**: The chart's Options tab, the strike ticket and the
  order ticket read the listed contracts: real strikes and expirations, each
  contract's bid, ask, last, session volume and open interest, and its IV and
  greeks (the feed's own, or solved from the contract's own quote). A figure
  the feed does not give reads "—". The chain opens on the nearest listed
  expiration at least 30 days out and can switch to any listed one
- **Rejection Reasons & Fix Order**: A refused order is recorded with the
  broker's own explanation and a route back to a corrected ticket
- **Ended-Order Dispositions**: Orders that never became a position group by
  how each one ended — canceled, expired, replaced, done for day
- **Position Tracking**: Real-time position monitoring
- **Order Audit Trail (CSV)**: Portfolio's "Download audit trail (CSV)" exports
  every order you placed (up to 5,000, newest first): its levels and where they
  came from, the rules version, what the broker did with it and why it refused,
  the fill, the plan it was placed on, and how the trade closed with its P/L.
  Read with your own session, so it holds only your rows; cells a spreadsheet
  could run as a formula are written as text

### 5. Trading Interface
- **Guided Decision Mode**: One recommended action per symbol, in plain English,
  with the share count computed from a per-trade risk cap rather than typed by
  the user, and the risk and reward stated in dollars for that size. Only
  Execute-verdict setups with a priced trade plan are eligible — long or short,
  with a short additionally requiring a confirmed borrow at both render and
  submission — and every candidate is re-scanned live before the card renders
  and again before the
  order is submitted — a plan that de-armed or re-priced in between is refused,
  not placed. One tap opens a confirmation dialog restating symbol, side, size,
  risk and reward, with the "not personalized financial advice" disclosure
  directly above the button. Paper-only; a connected live brokerage disables the
  mode. Conservative caps ship by default (1% risk per trade, 3 trades a day, 10
  a week, 25% of equity deployed at once) and every recommendation *shown* is
  logged for later expectancy analysis. See `docs/GUIDED_DECISION_MODE.md`
- **Price-Increment Validation**: A limit price is snapped to the increment the
  instrument actually trades on before it reaches the broker. Buys round down
  and sells round up by default, so a correction never moves the order against
  the user; `Round down` / `Round to nearest` / `Round up` are selectable, the
  corrected price and the rule behind it are shown before submission, and an
  order that cannot be priced validly is blocked rather than sent
- **Staged Protocol Exit**: An order placed on the recommended levels exits in
  stages instead of all at once — 60% of the position at TP1, half of what
  remains at the final target, and a runner that keeps going. The stop covers
  the whole position, so a stop-out closes the trade completely. The exact
  share counts are shown on the ticket before the order is placed
- **Break-Even and Trailing Stop**: Once TP1 has been reached the stop moves to
  the entry price and then trails the best price seen by one unit of the trade's
  original risk. It only ever tightens, so a trade that has proved itself
  cannot come back as a loss
- **Final-Target Reversal Exit**: If price pushes through the final target and
  then falls back through it, what is left of the position is closed
- **Trade Log Settlement**: A closed trade is logged the moment it ends, with
  the exit left empty because the fill hasn't happened yet, and completed from
  the broker's own executions — real exit price, realized P/L, and which level
  produced the exit. A trade whose fills aren't in yet stays pending and is
  counted as pending; no exit price is ever invented
- **Order Ticket**: Create and submit market/limit orders
- **Paper Trading Orders**: Execute paper trades for backtesting
- **Live Order Execution**: Submit orders to brokers
- **Order Management**: View pending and filled orders
- **Order Types**: Market, limit, and conditional orders

### 6. Charts & Visualization
- **Lightweight Charts Integration**: Professional candlestick charts
- **10 Timeframes**: 1m → 1y, each candle aligned to its interval boundary
- **Live Chart Updates**: Real-time candlestick updates
- **Per-Candle Readout**: Docked panel reporting the hovered bar's OHLC, range,
  body share, close position and volume vs. its trailing average
- **Legend Toggle**: Show/hide price legend
- **Structural Level Overlays**: Visualize structural analysis on charts
- **Technical Indicators**: Support/resistance levels, trend lines

### 7. SnapTrade Integration
- **Account Linking**: Connect external brokerage accounts
- **Multi-Account Support**: Manage multiple SnapTrade accounts
- **Account Discovery**: Automatic account discovery and listing
- **Linked Account Portfolio**: View positions from linked brokers

### 8. Educational Resources
- **Beginner Glossary**: Educational terms for trading concepts
- **Pattern Explanations**: Learn about structural analysis and reversal patterns
- **Signal Definitions**: Understand scoring and signals
- **First-Run Introduction**: A 16-step walkthrough written for someone who has
  never placed a trade, covering every destination in the app — what it is for,
  where it is, and what happens when you use it. It runs in two shapes over one
  shared body of copy: a spotlight tour that auto-launches once per account,
  dimming the app and highlighting each element as it describes it, and
  `/welcome`, the same steps as a scannable page with a contents list and
  per-step anchors for anyone wanting a refresher. Reachable from Settings and
  from the Dashboard at any time; leaving it early and finishing it both count,
  and neither prompts again. Completion is stored per user rather than per
  browser, so it does not reappear on a second device
- **Saved Example Data**: Every figure in the introduction is drawn from one
  frozen after-hours SPY snapshot rather than live market data, so the copy can
  never contradict the picture beside it. Each figure is labelled as a saved
  example with the date it was taken, and states that the real screens will show
  different numbers. The example position size is verified against the shipped
  Guided caps in the test suite, so a change to a cap fails a test rather than
  leaving the walkthrough describing arithmetic the app no longer does

### 9. Dashboard & Analytics
- **Trading Dashboard**: Overview of portfolio and scan results
- **Scan Results Table**: View latest scan signals
- **Score Badges**: Visual display of pattern scores (1-10 scale)
- **Signal Cards**: Quick view of the highest-scoring setups
- **Shared Watchlists**: Share your Dashboard list by link, read-only, with
  anyone who has the link or only members you approve; a new link stops the old
  one. Viewers see symbols only and can keep the list as their own
- **Trendline Breaks**: Stocks in a long decline that broke up through their
  falling trendline, with an entry, a stop, a first target and what cancels
  each. Also on the stock's own page. Not scored, not traded automatically and
  labelled as unproven. Novice and Pro see a break confirmed at the close; Expert
  and Wall Street get the earlier confirmation, on a 5-minute bar during the
  session. For now all are checked once, each evening, and each card says when
  it was last checked
- **Fed Meetings Calendar**: The Federal Reserve's scheduled policy meetings on
  the Dashboard, and a note on a symbol's page in the week of a meeting. Dates
  only, from the Fed's own published calendar

### 10. Settings & Configuration
- **User Settings**: Customize preferences
- **API Key Management**: Configure Alpaca and SnapTrade keys
- **Notification Settings**: Control alerts and notifications
- **Default Watchlist Configuration**: Set up default scan lists

### 11. Broker Integrations
- **Alpaca Broker**:
  - Market data access
  - Paper and live trading
  - Alternative environment variable names support
- **SnapTrade SDK**:
  - Multi-broker access
  - Account linking
  - Order execution

### 12. Production Deployment
- **Vercel Framework**: Pinned Next.js framework for production
- **Environment Variables**: Secure configuration management
- **Production Build**: Optimized build configuration for deployment
- **Build Hardening**: Enhanced security for deploy pipeline

## Technical Implementation Details

### Architecture Layers

**Backend APIs** (`app/api/`):
- `/api/scan` - Core scanning engine
- `/api/batch-scan` - Batch ticker scanning
- `/api/market-scan` - Daily market scan
- `/api/intraday-scan` - On-demand intraday momentum scan
- `/api/bars` - OHLC bar data retrieval
- `/api/quote` - Current price quotes
- `/api/orders` - Order management
- `/api/portfolio` - Portfolio data
- `/api/snaptrade/connect` - SnapTrade linking
- `/api/snaptrade/accounts` - SnapTrade account management
- `/api/onboarding` - Whether the first-run introduction has been shown

**Frontend Pages** (`app/(app)/`):
- `/dashboard` - Main trading dashboard
- `/scanner` - Market scan interface
- `/portfolio` - Portfolio management
- `/ticker/[...symbol]` - Individual stock analysis (catch-all route so symbols like BTC/USD route correctly)
- `/settings` - User configuration
- `/glossary` - Educational resources
- `/welcome` - The first-run introduction, as a re-readable page

**Core Libraries** (`lib/`):
- Structural analysis calculations (levels, angles and timing)
- `strat/` - Pattern recognition algorithms
- `analysis/` - Trend and pivot analysis
- `brokers/` - Broker integrations
- `data/` - Data providers (Alpaca)
- `scoring/` - Pattern scoring system
- `marketScan.ts` - Market scanning orchestration
- `scanTicker.ts` - Individual ticker scanning

### Data Storage
- **Supabase Database**: User data, trades, scan history
- **Initial Schema**: User accounts, portfolios, trade history, scan results

## Performance & Reliability

- **Live Updates**: Real-time chart and data updates
- **Batch Processing**: Efficient scanning of multiple tickers
- **Caching**: Smart caching of market data
- **Error Handling**: Comprehensive error handling with fallbacks
- **Rate Limiting**: Alpaca API rate limit management

## Security Features

- **Encrypted Environment Variables**: Secure credential storage
- **Server-Side Auth**: Secure session validation
- **API Rate Limiting**: Protection against abuse
- **Input Validation**: Zod-based request validation
- **CORS Protection**: Cross-origin security measures

## Data Sources

- **Alpaca API**: Stock market data and trading
- **SnapTrade API**: Multi-broker connectivity
- **Crypto Data**: Bitcoin and cryptocurrency support
- **Real-time Quotes**: Current market pricing

## User Experience Features

- **Responsive Design**: Works on desktop and mobile
- **Tailwind CSS**: Modern, clean interface
- **Lucide Icons**: Professional iconography
- **Score Badges**: Visual pattern strength indicators
- **Signal Cards**: Quick-scan format for setup discovery
- **Data Tables**: Comprehensive result viewing

## Testing & Quality Assurance

- **Structural Analysis Tests**: Unit tests for structural analysis calculations
- **Strat Tests**: Unit tests for pattern recognition
- **Vitest Integration**: Modern test framework
- **ESLint Configuration**: Code quality enforcement
