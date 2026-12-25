# Examples

The same four programs in Python and JavaScript. Each one is a single file, and each reads your key from `ODDSFLOOR_KEY`.

| Example | What it shows |
|---|---|
| `best_price` | The best price for each side of every NFL moneyline across the books on your key, as a table. One REST call. |
| `line_moves` | Every price that moves in one league, printed as it moves, from one WebSocket subscription. |
| `live_board` | A local copy of one league kept current with `Board`, and a summary line every 5 seconds. |
| `injuries_props` | Injury reports joined to player prop prices on `playerId`. Injuries are an add-on: a key without it gets a `403`, and the example prints the API's message. |

`line_moves`, `live_board` and `injuries_props` take a league slug as their one argument (`nba`, `nhl` and so on). Stop the two stream examples with Ctrl+C.

## Your key

Keep it on your server, in the environment. Never in the code.

```bash
export ODDSFLOOR_KEY=ofk_your_key_here        # macOS, Linux, Git Bash
```

```powershell
$env:ODDSFLOOR_KEY = "ofk_your_key_here"      # PowerShell
```

No key yet? Start a free 3-day trial at https://oddsfloorapi.com/.

## Python

```bash
pip install "oddsfloor[stream]"     # the stream extra is for line_moves and live_board
cd examples/python
python best_price.py
python line_moves.py nba
python live_board.py nhl
python injuries_props.py nba
```

From a clone of this repo, install the client from source instead: `pip install -e "python[stream]"` at the repo root.

## JavaScript

Node 20 or later. `package.json` here installs the client from `../../js`, so build that first:

```bash
cd js && npm install && npm run build && cd ..
cd examples/js && npm install
node best_price.mjs
node line_moves.mjs nba
node live_board.mjs nhl
node injuries_props.mjs nba
```

To run one in your own project instead, `npm install oddsfloor` and copy the file.

Every route, param and field these use is in the docs: https://oddsfloorapi.com/api-docs
