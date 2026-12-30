// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import "./ILatheonV8.sol";

/// @notice The part of LatheonDistributionPoolV81Native this contract uses.
interface ILatheonDistributionV81 {
    function poolCount() external view returns (uint256);
    function pools(uint256 i) external view returns (address);
    function deposit(uint256 amount, uint256[] calldata commitments) external payable;
}

/// @title Latheon Pay Router V3 (testnet only, not audited; 29 December 2026)
/// @notice LatheonPayRouterV2 over the V8.1 pools: the number of pools is the distribution router's (it was fixed at
///         four), nothing else changes.
/// @notice Since V2, a one-time payer key. The buyer's wallet makes a new key for each payment and puts its address into
///         the payment. Every proof of the payment is bound to it. Later the buyer proves "I paid this" with one signature
///         of this key: short enough for any QR code, and it does not show which deposits paid.
/// @notice Pays a shop an exact price from private V8.1 notes and puts the change back into the pools as new notes of the
///         buyer, all in one transaction. The V8.1 pools, circuits and router are used as they are.
///           - The shop's order is orderRef = keccak256(abi.encode(merchant, price, salt)), shown as a QR code.
///           - The buyer proves notes worth `total` >= price. In every proof the recipient is this contract and the
///             payment reference is instructionsHash(...), so the proofs work only for this shop, price, order, change
///             and payer key.
///           - The shop gets exactly `price`; `total - price` is deposited with the buyer's `changeCommitments`.
///         Anyone may send the transaction: the sender cannot change where the money goes. There is no owner and no fee,
///         and the contract holds no coin between transactions.
contract LatheonPayRouterV3 {

    uint256 public constant MAX_NOTES_IN = 16;
    uint256 public constant PAYOUT_GAS = 100_000;

    ILatheonDistributionV81 public immutable distribution;
    ILatheonPoolV8Native[] public pools;

    /// @notice Orders already paid: an order is paid at most once.
    mapping(bytes32 => bool) public paidOrders;

    bool private entered;
    bool private settling;   // true only while the pools pay this contract

    struct NoteIn {
        uint256 pool;        // index in `pools`
        ProofV8 proof;
        uint256 root;
        uint256 nullifierHash;
    }

    struct Order {
        address merchant;
        uint256 price;
        bytes32 salt;        // random, chosen by the shop for each order
    }

    /// @param payerKey the one-time key of this payment; it must never be used twice, or two payments become linked.
    event Paid(bytes32 indexed orderRef, address indexed merchant, uint256 price, uint256 change, address payerKey);

    constructor(address distributionAddress) {
        require(distributionAddress != address(0), "Zero distribution");
        distribution = ILatheonDistributionV81(distributionAddress);
        uint256 n = distribution.poolCount();
        for (uint256 i = 0; i < n; i++) pools.push(ILatheonPoolV8Native(distribution.pools(i)));
    }

    /// @dev Coins are accepted only from the pools and only during pay(). A direct withdrawal of a note to this contract
    ///      therefore fails in the pool, and the note stays unspent.
    receive() external payable {
        require(settling, "Not settling");
    }

    function orderRefOf(Order calldata order) public pure returns (bytes32) {
        return keccak256(abi.encode(order.merchant, order.price, order.salt));
    }

    /// @notice What every proof of a payment carries as its payment reference.
    /// @dev `total` is included so that nobody can send only some of the buyer's notes.
    function instructionsHash(Order calldata order, uint256 total, uint256[] calldata changeCommitments, address payerKey) public pure returns (bytes32) {
        return keccak256(abi.encode(orderRefOf(order), total, changeCommitments, payerKey));
    }

    /// @notice Pay `order` with `notes` worth exactly `total`; the change goes back into the pools.
    /// @param changeCommitments the buyer's new notes for total - price, in the router's order (largest first); empty
    ///        when the notes match the price.
    /// @param payerKey address of the buyer's one-time key for this payment.
    function pay(NoteIn[] calldata notes, Order calldata order, uint256 total, uint256[] calldata changeCommitments, address payerKey) external {
        require(!entered, "Reentrant call");
        entered = true;

        require(order.merchant != address(0) && order.merchant != address(this), "Bad merchant");
        require(order.price > 0, "Zero price");
        require(payerKey != address(0), "No payer key");
        require(notes.length > 0 && notes.length <= MAX_NOTES_IN, "Bad number of notes");
        require(total >= order.price, "Notes are below the price");
        bytes32 orderRef = orderRefOf(order);
        require(!paidOrders[orderRef], "Order already paid");
        paidOrders[orderRef] = true;

        bytes32 ref = instructionsHash(order, total, changeCommitments, payerKey);
        uint256 before = address(this).balance;
        settling = true;
        for (uint256 i = 0; i < notes.length; i++) {
            NoteIn calldata n = notes[i];
            require(n.pool < pools.length, "Unknown pool");
            pools[n.pool].withdraw(n.proof, n.root, n.nullifierHash, ExtDataV8(address(this), address(0), 0, ref, block.chainid));
        }
        settling = false;
        require(address(this).balance - before == total, "Notes do not match the total");

        uint256 change = total - order.price;
        if (change > 0) distribution.deposit{value: change}(change, changeCommitments);
        else require(changeCommitments.length == 0, "No change expected");

        require(_send(order.merchant, order.price), "Shop payment failed");
        emit Paid(orderRef, order.merchant, order.price, change, payerKey);
        entered = false;
    }

    /// @dev Limited gas and no return data copied, as in the pools.
    function _send(address to, uint256 amount) private returns (bool ok) {
        uint256 g = PAYOUT_GAS;
        assembly {
            ok := call(g, to, amount, 0, 0, 0, 0)
        }
    }
}
