// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import "./ILatheonV8.sol";

/// @notice The part of the V9 deposit router (pq/pool/src/hybrid_router.rs) this contract uses.
interface ILatheonRouterV9 {
    function deposit(uint256 amount, uint256[] calldata classic, uint32[9][] calldata pq) external payable;
}

/// @title Latheon Move to V9 (testnet only, not audited, not deployed; 1 January 2027)
/// @notice Moves private notes of the V8 and V8.1 pools into the V9 pools in one transaction. The coins never reach an
///         address of the owner.
///           - The owner proves old notes worth `total`. In every proof the recipient is this contract and the payment
///             reference is instructionsHash(...), so the proofs work only for these new notes.
///           - The coins go through the V9 deposit router into the new notes, both halves of which are in the reference.
///         Anyone may send the transaction: the sender cannot change where the money goes. Either everything moves or
///         nothing does. There is no owner and no fee, and the contract holds no coin between transactions.
///         What everyone can see: how many notes of which sizes moved, and the sizes of the new ones. Which deposits the old
///         notes were stays hidden, as in any withdrawal.
contract LatheonMoveV9 {

    /// 16 notes in become at most 16 notes out when the sizes of both generations are the same.
    uint256 public constant MAX_NOTES_IN = 16;

    ILatheonRouterV9 public immutable router;
    ILatheonPoolV8Native[] public pools;

    bool private entered;
    bool private settling;   // true only while the old pools pay this contract

    struct NoteIn {
        uint256 pool;        // index in `pools`
        ProofV8 proof;
        uint256 root;
        uint256 nullifierHash;
    }

    event Moved(uint256 total, uint256 notesIn, uint256 notesOut);

    constructor(address routerAddress, address[] memory oldPools) {
        require(routerAddress.code.length > 0, "No router");
        require(oldPools.length > 0, "No pools");
        router = ILatheonRouterV9(routerAddress);
        for (uint256 i = 0; i < oldPools.length; i++) {
            require(oldPools[i].code.length > 0, "No pool");
            for (uint256 j = 0; j < i; j++) require(oldPools[j] != oldPools[i], "Duplicate pool");
            pools.push(ILatheonPoolV8Native(oldPools[i]));
        }
    }

    /// @dev Coins are accepted only from the old pools and only during move(). A direct withdrawal of a note to this
    ///      contract therefore fails in the pool, and the note stays unspent.
    receive() external payable {
        require(settling, "Not settling");
    }

    function poolCount() external view returns (uint256) {
        return pools.length;
    }

    /// @notice What every proof of a move carries as its payment reference.
    /// @dev `total` is included so that nobody can send only some of the notes.
    function instructionsHash(uint256 total, uint256[] calldata classic, uint32[9][] calldata pq) public pure returns (bytes32) {
        return keccak256(abi.encode(total, classic, pq));
    }

    /// @notice Move `notes` worth exactly `total` into new notes, in the router's order (largest first).
    function move(NoteIn[] calldata notes, uint256 total, uint256[] calldata classic, uint32[9][] calldata pq) external {
        require(!entered, "Reentrant call");
        entered = true;
        require(notes.length > 0 && notes.length <= MAX_NOTES_IN, "Bad number of notes");

        bytes32 ref = instructionsHash(total, classic, pq);
        uint256 before = address(this).balance;
        settling = true;
        for (uint256 i = 0; i < notes.length; i++) {
            NoteIn calldata n = notes[i];
            require(n.pool < pools.length, "Unknown pool");
            pools[n.pool].withdraw(n.proof, n.root, n.nullifierHash, ExtDataV8(address(this), address(0), 0, ref, block.chainid));
        }
        settling = false;
        require(address(this).balance - before == total, "Notes do not match the total");

        router.deposit{value: total}(total, classic, pq);
        emit Moved(total, notes.length, classic.length);
        entered = false;
    }
}
