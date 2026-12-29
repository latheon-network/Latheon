// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import "./ILatheonV8.sol";

/// @title Latheon Distribution Pool — V8.1, native coin, any number of pools (testnet only, not audited)
/// @notice The V8 router (LatheonDistributionPoolV8Native) for 1 to 16 pools instead of exactly four: the pools are given
///         to the constructor, in descending denominations, each dividing the one before. The canonical greedy split,
///         the limits, deposit, withdrawMany and the events are the same. The list is fixed at deployment and there is
///         no owner; a new denomination means deploying a new router over the old pools and the new one, so the notes
///         already in the pools stay where they are.
///         No receive(): the router never holds the coin between transactions.
contract LatheonDistributionPoolV81Native {

    uint256 public constant MAX_POOLS = 16;
    uint256 public constant MAX_NOTES = 32;
    uint256 public constant MAX_WITHDRAWALS = 16;

    ILatheonPoolV8Native[] public pools;
    uint256[] public denominations;

    struct Withdrawal {
        uint256 pool;
        ProofV8 proof;
        uint256 root;
        uint256 nullifierHash;
        uint256 fee;         // this note's relayer fee, bound into its proof (0 for none)
        bytes32 paymentRef;  // this note's payment reference or random bytes, bound into its proof
    }

    event Distributed(address indexed depositor, uint256 amount, uint256 notes);
    event WithdrawnMany(address indexed recipient, uint256 paid, uint256 skipped);
    event NoteSkipped(uint256 indexed pool, uint256 nullifierHash);

    constructor(address[] memory poolAddresses) {
        require(poolAddresses.length > 0 && poolAddresses.length <= MAX_POOLS, "Bad number of pools");
        for (uint256 i = 0; i < poolAddresses.length; i++) {
            ILatheonPoolV8Native p = ILatheonPoolV8Native(poolAddresses[i]);
            require(address(p) != address(0), "Zero pool");
            require(p.token() == address(0), "Not a native pool");
            uint256 d = p.DENOMINATION();
            require(d > 0, "Zero denomination");
            if (i > 0) require(denominations[i - 1] > d && denominations[i - 1] % d == 0, "Denominations must be descending and divide each other");
            pools.push(p);
            denominations.push(d);
        }
    }

    /// @notice How many pools (and denominations) this router has.
    function poolCount() external view returns (uint256) { return pools.length; }

    /// @notice address(0): the router moves the native coin.
    function token() external pure returns (address) { return address(0); }

    function split(uint256 amount) public view returns (uint256[] memory counts, uint256 total) {
        uint256 n = denominations.length;
        require(amount > 0, "Zero amount");
        require(amount % denominations[n - 1] == 0, "Amount is not a multiple of the smallest denomination");
        counts = new uint256[](n);
        uint256 rest = amount;
        for (uint256 i = 0; i < n; i++) {
            uint256 d = denominations[i];
            counts[i] = rest / d;
            rest -= counts[i] * d;
            total += counts[i];
        }
    }

    /// @notice Deposit msg.value as the canonical set of notes; `amount` must equal msg.value.
    function deposit(uint256 amount, uint256[] calldata commitments) external payable {
        require(msg.value == amount, "msg.value must equal amount");
        (uint256[] memory counts, uint256 total) = split(amount);
        require(total <= MAX_NOTES, "Too many notes");
        require(commitments.length == total, "Wrong number of commitments");
        for (uint256 i = 0; i < total; i++) {
            for (uint256 j = i + 1; j < total; j++) {
                require(commitments[i] != commitments[j], "Duplicate commitment");
            }
        }
        uint256 k = 0;
        for (uint256 i = 0; i < counts.length; i++) {
            if (counts[i] == 0) continue;
            uint256 d = denominations[i];
            ILatheonPoolV8Native p = pools[i];
            for (uint256 n = 0; n < counts[i]; n++) {
                p.deposit{value: d}(commitments[k]);
                k++;
            }
        }
        emit Distributed(msg.sender, amount, total);
    }

    /// @notice Withdraw several notes to one recipient in one transaction; skips notes already spent.
    /// @return paid the number of notes paid out.
    function withdrawMany(Withdrawal[] calldata items, address recipient, address relayer) external returns (uint256 paid) {
        require(items.length > 0, "No withdrawals");
        require(items.length <= MAX_WITHDRAWALS, "Too many withdrawals");
        uint256 skipped = 0;
        uint256 poolCount_ = pools.length;
        for (uint256 i = 0; i < items.length; i++) {
            Withdrawal calldata w = items[i];
            require(w.pool < poolCount_, "Unknown pool");
            ILatheonPoolV8Native p = pools[w.pool];
            if (p.nullifierHashes(w.nullifierHash)) {
                skipped++;
                emit NoteSkipped(w.pool, w.nullifierHash);
                continue;
            }
            p.withdraw(w.proof, w.root, w.nullifierHash, ExtDataV8(recipient, relayer, w.fee, w.paymentRef, block.chainid));
            paid++;
        }
        require(paid > 0, "Nothing to withdraw");
        emit WithdrawnMany(recipient, paid, skipped);
    }
}
