'use client';
import { useEffect, useState } from 'react';
import { api, API_BASE_URL } from '@/lib/api';
import Link from 'next/link';
import { Plus, Download, Trash2, Edit, Layers, Share2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { format } from 'date-fns';
import ConfirmModal from '@/components/ConfirmModal';
import { TableRowsSkeleton } from '@/components/Skeleton';

export default function InvoicesPage() {
  const [invoices, setInvoices] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  // Filters State
  const [filterStatus, setFilterStatus] = useState('all');
  const [filterMonth, setFilterMonth] = useState('');
  const [filterRoom, setFilterRoom] = useState('');

  // Delete modal state
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<number | null>(null);

  // Pagination State
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10;

  useEffect(() => {
    setCurrentPage(1);
  }, [filterStatus, filterMonth, filterRoom]);

  const fetchInvoices = async () => {
    try {
      const { data } = await api.get('/invoices');
      setInvoices(data);
    } catch (error) {
      toast.error('Failed to fetch invoices');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchInvoices();
  }, []);

  const handleDeleteClick = (id: number) => {
    setSelectedInvoiceId(id);
    setDeleteModalOpen(true);
  };

  const handleConfirmDelete = async () => {
    if (selectedInvoiceId === null) return;
    try {
      await api.delete(`/invoices/${selectedInvoiceId}`);
      toast.success('Invoice deleted successfully');
      fetchInvoices();
    } catch (error: any) {
      toast.error(error.response?.data?.detail || 'Failed to delete invoice');
    } finally {
      setDeleteModalOpen(false);
      setSelectedInvoiceId(null);
    }
  };

  const [sharingId, setSharingId] = useState<number | null>(null);

  // Fetches the generated PDF for an invoice. The backend names the file
  // Invoice_<tenant>_<month>.pdf; fall back to the invoice id only if the
  // header is missing.
  const fetchInvoicePdf = async (id: number): Promise<{ blob: Blob; filename: string }> => {
    const response = await api.get(`/invoices/${id}/download`, {
      responseType: 'blob'
    });
    const disposition = response.headers['content-disposition'] as string | undefined;
    const match = disposition?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
    const filename = match ? decodeURIComponent(match[1]) : `invoice_${id}.pdf`;
    return { blob: new Blob([response.data], { type: 'application/pdf' }), filename };
  };

  const saveBlob = (blob: Blob, filename: string) => {
    const windowUrl = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = windowUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => window.URL.revokeObjectURL(windowUrl), 1000);
  };

  const handleDownload = async (id: number) => {
    try {
      const { blob, filename } = await fetchInvoicePdf(id);
      saveBlob(blob, filename);
      toast.success('PDF downloaded');
    } catch (error) {
      toast.error('Failed to download PDF');
    }
  };

  const shareMessage = (invoice: any) => {
    const month = format(new Date(`${invoice.month}-01`), 'MMMM yyyy');
    const room = invoice.room_no || invoice.tenant?.room_no;
    const due = invoice.total_amount - invoice.received_amount - (invoice.wallet_adjustment || 0);
    const lines = [
      `Rent invoice for ${month}${room ? ` (Room ${room})` : ''}`,
      invoice.tenant?.name ? `Tenant: ${invoice.tenant.name}` : null,
      `Total: ₹${invoice.total_amount.toFixed(2)}`,
      due > 0 ? `Due: ₹${due.toFixed(2)}` : 'Status: Paid',
    ];
    return lines.filter(Boolean).join('\n');
  };

  // Opens the device's share sheet (WhatsApp, email, Drive, ...) with the PDF.
  const shareFile = async (file: File, text: string) => {
    try {
      await navigator.share({ files: [file], title: file.name, text });
    } catch (error) {
      const name = (error as DOMException)?.name;
      if (name === 'AbortError') return; // user closed the share sheet
      if (name === 'NotAllowedError') {
        // Some browsers (notably Safari) drop the click's permission while the
        // PDF is being generated. Ask for one more tap to open the sheet.
        toast((t) => (
          <span className="flex items-center gap-3">
            Invoice PDF is ready
            <button
              className="px-3 py-1 bg-blue-600 text-white rounded-md text-sm"
              onClick={() => {
                toast.dismiss(t.id);
                shareFile(file, text);
              }}
            >
              Share
            </button>
          </span>
        ), { duration: 10000 });
        return;
      }
      toast.error('Failed to share PDF');
    }
  };

  const handleShare = async (invoice: any) => {
    setSharingId(invoice.id);
    try {
      const { blob, filename } = await fetchInvoicePdf(invoice.id);
      const file = new File([blob], filename, { type: 'application/pdf' });
      const text = shareMessage(invoice);

      if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
        await shareFile(file, text);
      } else {
        // Desktop browsers without file sharing: save it so it can be attached anywhere.
        saveBlob(blob, filename);
        toast.success('Sharing is not supported on this browser, so the PDF was downloaded instead');
      }
    } catch {
      toast.error('Failed to generate PDF');
    } finally {
      setSharingId(null);
    }
  };

  // Client-side filtering
  const filteredInvoices = invoices.filter((invoice) => {
    const matchesStatus = filterStatus === 'all' ? true : invoice.status === filterStatus;
    const matchesMonth = filterMonth ? invoice.month === filterMonth : true;
    const matchesRoom = filterRoom ? (invoice.room_no || invoice.tenant?.room_no) === filterRoom : true;
    return matchesStatus && matchesMonth && matchesRoom;
  });

  const roomOptions = Array.from(
    new Set(invoices.map((invoice) => invoice.room_no || invoice.tenant?.room_no).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const totalItems = filteredInvoices.length;
  const totalPages = Math.ceil(totalItems / itemsPerPage);
  const paginatedInvoices = filteredInvoices.slice(
    (currentPage - 1) * itemsPerPage,
    currentPage * itemsPerPage
  );

  return (
    <div className="space-y-6">
      <div className="flex justify-between items-center">
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Invoices</h1>
        <div className="flex items-center gap-3">
          <Link
            href="/invoices/bulk"
            className="flex items-center px-4 py-2 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-600 transition-colors"
          >
            <Layers className="h-5 w-5 mr-2" />
            Bulk Create
          </Link>
          <Link
            href="/invoices/new"
            className="flex items-center px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
          >
            <Plus className="h-5 w-5 mr-2" />
            Create Invoice
          </Link>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white dark:bg-gray-800 p-4 rounded-xl shadow-sm border border-gray-100 dark:border-gray-700 grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div>
          <label className="block text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase mb-1">Status</label>
          <select 
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value)}
            className="w-full text-sm rounded-lg border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-white"
          >
            <option value="all">All</option>
            <option value="paid">Paid</option>
            <option value="unpaid">Unpaid</option>
          </select>
        </div>
        <div>
          <label className="block text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase mb-1">Month</label>
          <input 
            type="month" 
            value={filterMonth}
            onChange={(e) => setFilterMonth(e.target.value)}
            className="w-full text-sm rounded-lg border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-white"
          />
        </div>
        <div>
          <label className="block text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase mb-1">Room</label>
          <select
            value={filterRoom}
            onChange={(e) => setFilterRoom(e.target.value)}
            className="w-full text-sm rounded-lg border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-white"
          >
            <option value="">All Rooms</option>
            {roomOptions.map((room) => (
              <option key={room} value={room}>Room {room}</option>
            ))}
          </select>
        </div>
      </div>

      {/* Invoices Table */}
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-sm border border-gray-100 dark:border-gray-700 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
            <thead className="bg-gray-50 dark:bg-gray-900/50">
              <tr>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Month</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Tenant / Room</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Electricity</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Total Amount</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Status</th>
                <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Actions</th>
              </tr>
            </thead>
            <tbody className="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
              {loading ? (
                <TableRowsSkeleton rows={8} columns={6} />
              ) : paginatedInvoices.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-6 py-4 text-center text-gray-500 dark:text-gray-400">No invoices found</td>
                </tr>
              ) : (
                paginatedInvoices.map((invoice) => (
                  <tr key={invoice.id} className="hover:bg-gray-50 dark:hover:bg-gray-700/60 transition-colors">
                    <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900 dark:text-white">
                      {format(new Date(`${invoice.month}-01`), 'MMMM yyyy')}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="text-sm font-medium text-gray-900 dark:text-white">Room {invoice.room_no || invoice.tenant?.room_no || 'N/A'}</div>
                      {invoice.tenant && <div className="text-xs text-gray-500 dark:text-gray-400">{invoice.tenant.name}</div>}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                      {invoice.electricity_units} units (₹{invoice.electricity_charge.toFixed(2)})
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-sm font-bold text-gray-900 dark:text-white">
                      ₹{invoice.total_amount.toFixed(2)}
                      <div className="text-xs font-normal text-gray-500 dark:text-gray-400">
                        Due: ₹{(invoice.total_amount - invoice.received_amount - (invoice.wallet_adjustment || 0)).toFixed(2)}
                      </div>
                      {invoice.wallet_adjustment > 0 && (
                        <div className="text-[10px] text-blue-600 dark:text-blue-400 font-semibold">
                          Wallet Adj: -₹{invoice.wallet_adjustment.toFixed(2)}
                        </div>
                      )}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <span className={`px-2 py-1 inline-flex text-xs leading-5 font-semibold rounded-full ${
                        invoice.status === 'paid' ? 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300' : 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300'
                      }`}>
                        {invoice.status}
                      </span>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium space-x-3">
                      <button 
                        onClick={() => handleDownload(invoice.id)} 
                        className="text-green-600 dark:text-green-400 hover:text-green-900 dark:hover:text-green-300"
                        title="Download Invoice PDF"
                      >
                        <Download className="h-5 w-5 inline" />
                      </button>
                      <button
                        onClick={() => handleShare(invoice)}
                        disabled={sharingId === invoice.id}
                        className="text-blue-600 dark:text-blue-400 hover:text-blue-900 dark:hover:text-blue-300 disabled:opacity-50 disabled:cursor-wait"
                        title="Share Invoice PDF"
                      >
                        <Share2 className={`h-5 w-5 inline ${sharingId === invoice.id ? 'animate-pulse' : ''}`} />
                      </button>
                      <Link 
                        href={`/invoices/${invoice.id}/edit`} 
                        className="text-indigo-600 dark:text-indigo-400 hover:text-indigo-900 dark:hover:text-indigo-300 inline-block"
                        title="Edit Invoice"
                      >
                        <Edit className="h-5 w-5 inline" />
                      </Link>
                      <button 
                        onClick={() => handleDeleteClick(invoice.id)} 
                        className="text-red-600 dark:text-red-400 hover:text-red-900 dark:hover:text-red-300"
                        title="Delete Invoice"
                      >
                        <Trash2 className="h-5 w-5 inline" />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination controls */}
        {totalItems > itemsPerPage && (
          <div className="bg-white dark:bg-gray-800 px-4 py-3 border-t border-gray-200 dark:border-gray-700 flex items-center justify-between sm:px-6">
            <div className="flex-1 flex justify-between sm:hidden">
              <button
                onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                disabled={currentPage === 1}
                className="relative inline-flex items-center px-4 py-2 border border-gray-300 dark:border-gray-600 text-sm font-medium rounded-md text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 hover:bg-gray-50 dark:hover:bg-gray-600 disabled:opacity-50"
              >
                Previous
              </button>
              <button
                onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                disabled={currentPage === totalPages}
                className="ml-3 relative inline-flex items-center px-4 py-2 border border-gray-300 dark:border-gray-600 text-sm font-medium rounded-md text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 hover:bg-gray-50 dark:hover:bg-gray-600 disabled:opacity-50"
              >
                Next
              </button>
            </div>
            <div className="hidden sm:flex-1 sm:flex sm:items-center sm:justify-between">
              <div>
                <p className="text-sm text-gray-700 dark:text-gray-400">
                  Showing <span className="font-medium">{(currentPage - 1) * itemsPerPage + 1}</span> to <span className="font-medium">{Math.min(currentPage * itemsPerPage, totalItems)}</span> of <span className="font-medium">{totalItems}</span> results
                </p>
              </div>
              <div>
                <nav className="relative z-0 inline-flex rounded-md shadow-sm -space-x-px" aria-label="Pagination">
                  <button
                    onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                    disabled={currentPage === 1}
                    className="relative inline-flex items-center px-3 py-2 rounded-l-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-sm font-medium text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-600 disabled:opacity-50"
                  >
                    Previous
                  </button>
                  <button
                    onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                    disabled={currentPage === totalPages}
                    className="relative inline-flex items-center px-3 py-2 rounded-r-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-sm font-medium text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-600 disabled:opacity-50"
                  >
                    Next
                  </button>
                </nav>
              </div>
            </div>
          </div>
        )}
      </div>

      <ConfirmModal 
        isOpen={deleteModalOpen}
        title="Delete Invoice"
        message="Are you sure you want to delete this invoice? This will reset the corresponding payments as well."
        confirmText="Yes, Delete"
        cancelText="Cancel"
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteModalOpen(false)}
        isDangerous={true}
      />
    </div>
  );
}
