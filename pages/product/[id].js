import React, { useState, useEffect, useCallback } from 'react'
import { useRouter } from 'next/router'
import ViewProduct from '@/components/productComps/viewProduct';
import EditProduct from '@/components/productComps/editProduct';
import useWsinfoStore from '@/stores/wsinfo';
import useStaffStore from '@/stores/staffStore';
import { can } from '@/lib/rbac';

export default function ProductDetails() {
    const [product, setProduct] = useState(null);
    const [saleItems, setSaleItems] = useState([]);
    const [isEditing, setIsEditing] = useState(false);
    const router = useRouter()
    const {id} = router.query
    const store = useWsinfoStore((state) => state.wsinfo);
    const staff = useStaffStore((state) => state.staff);
    const storeNo = store?.storeNo || '';
    const [salesLoading, setSalesLoading] = useState(true);
    const [salesError, setSalesError] = useState('');
    const [salesRefresh, setSalesRefresh] = useState(0);
    const canWriteProducts = can(staff, 'product:write');

    const fetchSelectedProduct = useCallback(async () => {
      if (!id || !storeNo) return;
      try {
        const result = await window.electronAPI.realmOperation('getProductById', id);
        if (result.success) {
          setProduct(result.product);
        } else {
          console.error('Failed to fetch product:', result.error);
        }
      } catch (error) {
        console.error('Error fetching product:', error);
      }
    }, [id, storeNo]);

    useEffect(() => {
      setProduct(null);
      fetchSelectedProduct();
    }, [fetchSelectedProduct]);

    useEffect(() => {
      let cancelled = false;
      setSaleItems([]);
      setSalesError('');
      setSalesLoading(true);
      if (!id || !storeNo) return;

      const loadSales = async () => {
        try {
          const result = await window.electronAPI.realmOperation('getSaleItemsByProductId', id, storeNo);
          if (!result.success) throw new Error(result.error || 'Unable to load product sales.');
          if (!cancelled) setSaleItems(result.saleItems || []);
        } catch (error) {
          if (!cancelled) setSalesError(error.message || 'Unable to load product sales.');
        } finally {
          if (!cancelled) setSalesLoading(false);
        }
      };
      loadSales();
      return () => { cancelled = true; };
    }, [id, storeNo, salesRefresh]);

    const fetchProductSales = () => setSalesRefresh(value => value + 1);

    const handleArchiveProduct = async () => {
      if (!canWriteProducts) return;
      if (!storeNo) return;
      const result = await window.electronAPI.realmOperation('archiveProduct', id, storeNo);
      if (result.success) {
        console.log("product was archived succesifully");
        router.push('/product');
      } else {
        console.error('Failed to archive product');
      }
    }

    const handleEditState = () => {
      if (!canWriteProducts) return;
      if (isEditing){
        setIsEditing(false)
      } else {
        setIsEditing(true)
      }
    }

  return isEditing? (
    <div>
      {
        product && <EditProduct 
          product={product}
          handleEditState={handleEditState}
          fetchSelectedProduct={fetchSelectedProduct}
        />
      } 
    </div>
  ) : (
    <div className=''>
        {product && <ViewProduct 
          product={product} 
          fetchSelectedProduct={fetchSelectedProduct} 
          saleItems={saleItems} 
          fetchProductSales={fetchProductSales}
          salesLoading={salesLoading}
          salesError={salesError}
          handleArchiveProduct={handleArchiveProduct}
          handleEditState={handleEditState}
          canWriteProducts={canWriteProducts}
        />}
    </div>
  )
}
